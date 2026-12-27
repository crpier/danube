import type { Wake } from "./ink-wake"
// A tilted, displaced river bed. Its material coordinates travel downstream
// while the shoreline stays in graph space. All distances in 300-high units.
// Shared between the mesh and pigment passes. Blend two advected layers
// rather than multiplying time by a varying speed (which stretches without
// bound). The river bends stay anchored as the material passes through.
const flow = `
float travel(float t){
 return .52*clamp(size.x*.078,36.,118.)*(t+.042*sin(3.45*t));
}
float channel(float x){return 12.*sin(.011*x)+5.*sin(.023*x+.7);}
float centerWeight(float y){return 1.-smoothstep(42.,116.,abs(y-150.));}
`
const water = `#version 300 es
precision highp float;
uniform vec2 size;
uniform float time;
uniform sampler2D wake;
uniform bool disturbed;
uniform int columns;
out vec3 position;
out vec3 gradient;
out vec3 current;
out vec3 ripple;
${flow}

vec3 surface(float x, float y){
 float t=time;
 float phase=3.45*t-.011*x+.003*y;
 float beat=pow(.5+.5*cos(phase),10.)+.42*pow(.5+.5*cos(phase-1.19),16.);
 // The faster central current slides through slower shallows.
 float dist=travel(t);
 float lane=y-channel(x);
 float mid=centerWeight(lane);
 float deep=x-dist;
 float bank=x-.53*dist;
 float u=deep+13.*sin(.042*lane+.018*deep-.18*t)+7.*cos(.062*lane+.017*deep);
 float v=lane+10.*sin(.014*u+.016*lane)+6.*cos(.035*u+.021*lane-.17*t);
 float outer=lane+9.*sin(.019*bank+.021*lane)+4.*cos(.04*bank+.02*lane);
 v=mix(outer,v,mid)+3.*sin(.061*lane-.016*bank)+1.5*beat;
 float h=mix(8.*sin(.023*bank-.036*v)+5.*cos(.018*bank+.068*v),
             10.*sin(.019*u-.024*v)+6.*cos(.014*u+.055*v-.13*t),mid);
 h+=2.6*sin(.117*v+.018*u)+1.55*cos(.169*v-.03*u-.17*t);
 h+=.76*sin(.24*v+.037*u)*cos(.013*deep);
 h=h*(.89+.19*beat)+4.*beat;
 return vec3(h,v,beat);
}
void main(){
 int row=gl_VertexID/(columns+1);
 float x=size.x*float(gl_VertexID%(columns+1))/float(columns);
 float y=float(row)*3.-30.;
 current=surface(x,y);
 float h=current.x;
 gradient=vec3(h-surface(x+.4,y).x,h-surface(x,y+.4).x,.4);
 ripple=vec3(0.);
 if(disturbed){
   vec2 dims=vec2(textureSize(wake,0));
   vec2 uv=vec2(x/size.x,clamp((y-.39*h)/300.,0.,1.));
   vec3 field=texture(wake,(uv*(dims-3.)+1.5)/dims).rgb*255.-128.;
   ripple=field*vec3(1./6.,.01,.01);
   h+=1.35*ripple.x;
   gradient.xy-=.54*ripple.yz;
   current.y+=.8*ripple.x;
 }
 position=vec3(x,y-.39*h,h);
 gl_Position=vec4(2.*x/size.x-1.,1.-position.y/150.,-h*.013,1.);
}`

const poolMaterial = `#version 300 es
precision highp float;
uniform vec2 size;
uniform float time;
uniform bool ribbon;
uniform float braid;
in vec3 position;
in vec3 gradient;
in vec3 current;
in vec3 ripple;
out vec4 color;
${flow}
float band(float x,float w){float v=x/w;return 1./(1.+v*v);}
// Signed distance to a breathing, scalloped spill. The superellipse shortens
// each bank toward its ends; no screen-aligned rectangle is painted underneath.
float shore(vec2 p){
 float t=time;
 float w=size.x;
 float a=p.x/w;
 float height=150.+channel(p.x)+6.*cos(.036*p.x-.51*t);
 float radius=110.+11.*sin(.021*p.x-.54*t)+6.*sin(.051*p.x-.35*t)+4.*current.z;
 // Two tapered currents braided behind page titles. The left tail is kept
 // narrow and low so the heading and any filter text have a quiet field.
 if(ribbon){
   float envelope=sin(3.141593*clamp((a-.12)/.87,0.,1.));
   float bend=sin(8.*a+.57*t)+.32*sin(19.*a-.41*t);
   float mid=138.-43.*a+21.*bend;
   float r=pow(max(0.,envelope),.61)*(20.+59.*a+10.*sin(.49*t+13.*a)+7.*current.z);
   float offset=6.*sin(.033*p.x-.52*t+.021*p.y)+3.*cos(.067*p.x+.32*t);
   // The approval fork closes downstream. The pipeline fork splits around
   // an island and rejoins before the end of the drawing.
   float fork=abs(braid)*smoothstep(.0,.55,envelope)*smoothstep(.0,.5,(a-.56)*braid+.25);
   if(braid>0.) fork=braid*smoothstep(.35,.55,a)*(1.-smoothstep(.7,.89,a));
   float split=46.*fork*(.9+.1*sin(17.*a-.38*t));
   float main=r*(1.-.47*fork)-abs(p.y-mid+offset+split);
   float side=r*(.33+.13*fork)-abs(p.y-mid-50.*cos(10.*a-.48*t)*(1.-fork)-split+offset*.71);
   return max(main,side)-max(0.,.12-a)*320.-max(0.,a-.99)*800.;
 }
 float y=(p.y-height)/radius;
 float x=(p.x-w*.5)/(.47*w)+(.011*sin(.076*p.y+.45*t)+.014*cos(.038*p.y-.37*t));
 float rim=1.-pow(pow(abs(x),4.)+y*y,.5);
 return rim*radius+3.6*sin(.081*p.x+.066*p.y-.57*t)+2.5*sin(.034*p.x-.105*p.y-.32*t)+1.4*sin(current.y*.17);
}
float hash(vec2 p){vec3 q=fract(p.xyx*vec3(.1031,.103,.0973));q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
void main(){
 vec2 p=position.xy;
 float d=shore(p);
 // Narrow offshoots split and rejoin the banks. Fade the last few units
 // around the drawing buffer so even the spray has no cropped edges.
 float drift=p.x*.028-time*.66+.7*cos(.014*p.y-.04*p.x+time*.21);
 float branch=4.2*cos(drift)+1.4-abs(d+9.+5.5*sin(drift+time*.34));
 d=max(d,branch);
 float margin=min(min(p.x,size.x-p.x),min(p.y,300.-p.y));
 vec2 slope=vec2(dFdx(d),-dFdy(d));
 // Small beads follow the flow; outside the mass they break the silhouette.
 float dist=travel(time);
 float deep=p.x-dist;
 float bankX=p.x-.53*dist;
 vec2 cell=p-vec2(.34*dist,channel(p.x)+4.*sin(.018*bankX));
 vec2 id=floor(cell/24.);
 vec2 delta=mod(cell,24.)-12.+12.*(vec2(hash(id),hash(id+7.))-.5);
 float seed=hash(id+21.);
 float radius=.65+4.4*pow(seed,7.);
 float distanceToBead=radius-length(delta*vec2(.87,1.));
 float mist=smoothstep(-14.,-4.,d)*(1.-smoothstep(-2.,8.,d));
 float bead=smoothstep(-.7,.7,distanceToBead)*mist;
 float opacity=max(smoothstep(-.85,.85,d),bead)*smoothstep(1.,11.,margin);
 if(opacity<.002) discard;
 vec3 n=normalize(gradient);
 vec2 bank=slope/max(.01,length(slope));
 n=normalize(n-vec3(bank,0.)*1.35*exp(-max(0.,d)*.23));
 vec3 r=reflect(vec3(0.,.31,-.95),n);
 float v=current.y;
 float key=.5+.5*sin(p.x*.013+.019*v+1.6*r.x);
 float line=r.y+.24*r.x;
 float light=band(line+.58,.091)*(.12+.88*key)*smoothstep(.0,.48,r.z);
 float rim=band(r.x-.66,.078)*smoothstep(.03,.81,-r.y);
 float gleam=band(line-.4,.054)*smoothstep(.6,.9,r.z);
 float vein=sin(v*.135+.014*deep+1.2*sin(v*.047-.13*time));
 float pigment=.48+.22*sin(.065*v+.014*deep)+.21*current.z+.17*n.y+.13*vein;
 vec3 body=vec3(.12,.008,.012)+vec3(.64,.056,.025)*pigment;
 body+=vec3(.26,.044,.024)*pow(.5+.5*vein,15.)*(.25+key*.75);
 body*=.65+.35*smoothstep(-13.,13.,position.z);
 body+=vec3(.91,.43,.32)*(.44*light+.28*rim+.12*gleam+.32*band(d-1.7,.82));
 body+=vec3(.18,.034,.02)*band(d-4.,4.);
 // Moving filaments and bubbles suspended just under the surface.
 float thread=sin(.32*v+.023*deep+2.*vein);
 body+=vec3(.21,.036,.014)*pow(.5+.5*thread,12.)*pow(key,3.);
 // Intermittent, tapered reflections drift with the current. Their bright
 // leading tips and fine wakes give the eye something to follow downstream.
 float lane=p.y-channel(p.x);
 float mid=centerWeight(lane);
 vec2 material=vec2(deep,lane+3.*sin(.026*deep+.043*lane));
 vec2 stream=material/vec2(208.,21.);
 stream.x+=hash(vec2(floor(stream.y),3.));
 vec2 streak=fract(stream);
 float seed2=hash(floor(stream));
 float track=streak.y-.28-.44*seed2-.08*sin(4.*streak.x+seed2*6.);
 float tail=smoothstep(.04,.73,streak.x)*(1.-smoothstep(.72,.79,streak.x));
 float tip=band(streak.x-.74,.014);
 float shine=(tail*.32+tip*.61)*band(track,.039)*smoothstep(.22,.81,seed2);
 body+=vec3(.86,.43,.28)*shine*mid;
 vec2 uv=material*vec2(.71,1.);
 vec2 block=floor(uv/38.);
 vec2 q=mod(uv,38.)-19.+18.*(vec2(hash(block+6.),hash(block+3.))-.5);
 float bubble=1.+3.*pow(hash(block+22.),4.);
 float air=(1.-smoothstep(bubble-.7,bubble+.6,length(q)))*smoothstep(6.,24.,d);
 body=mix(body,body*.44+vec3(.68,.27,.15)*band(length(q+vec2(.2,.48)*bubble),.69),air*.84*mid);
 body=mix(body,vec3(.49,.042,.022)+vec3(.53,.34,.26)*band(length(delta+radius*.38),.8),bead);
 // Catch the light on the advancing face, shade the trough. Only the
 // displaced water changes, so the quiet graph stays quiet at rest.
 float wakeSlope=dot(ripple.yz,vec2(.55,-.835));
 float crest=smoothstep(.05,.46,wakeSlope)*(.38+.62*band(ripple.x+1.5,2.4));
 float wakeLight=smoothstep(.035,.46,length(ripple.yz));
 body*=1.-.52*smoothstep(0.,8.,-ripple.x);
 body+=smoothstep(0.,7.,d)*(vec3(.41,.058,.032)*wakeLight*(.86+.14*vein)+vec3(.67,.38,.24)*crest);
 if(ribbon)opacity*=smoothstep(.115,.47,p.x/size.x)*(1.-smoothstep(.88,.99,p.x/size.x));
 color=vec4(body,opacity);
}`
type GL = WebGL2RenderingContext
function program(gl: GL, vertex: string, fragment: string) {
  const result = gl.createProgram()
  if (!result) throw new Error("No WebGL program")
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)
    if (!shader) throw new Error("No WebGL shader")
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(result, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(result)
  if (!gl.getProgramParameter(result, gl.LINK_STATUS)) {
    const reason = gl.getProgramInfoLog(result)
    gl.deleteProgram(result)
    throw new Error(reason ?? "Ink shader unavailable")
  }
  return result
}
export function inkScene(canvas: HTMLCanvasElement, ribbon = false) {
  const context = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
    premultipliedAlpha: false,
  })
  if (!context) return
  const gl = context
  const pool = program(gl, water, poolMaterial)
  const buffer = gl.createBuffer()
  if (!buffer) {
    gl.deleteProgram(pool)
    return
  }
  const texture = gl.createTexture()
  if (!texture) {
    gl.deleteBuffer(buffer)
    gl.deleteProgram(pool)
    return
  }
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  const poolUniforms = {
    size: gl.getUniformLocation(pool, "size"),
    time: gl.getUniformLocation(pool, "time"),
    columns: gl.getUniformLocation(pool, "columns"),
    braid: gl.getUniformLocation(pool, "braid"),
    ribbon: gl.getUniformLocation(pool, "ribbon"),
    disturbed: gl.getUniformLocation(pool, "disturbed"),
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer)
  let textureColumns = 0
  let columns = 0,
    count = 0
  function draw(w: number, t: number, wake?: Wake, braid = 0) {
    const cols = Math.min(1100, Math.ceil(Math.min(canvas.width, w) / 1.8))
    if (cols !== columns) {
      columns = cols
      const grid = new Uint32Array(6 * 120 * cols)
      count = 0
      for (let j = 0; j < 120; j++)
        for (let i = 0; i < cols; i++) {
          const a = j * (cols + 1) + i,
            b = a + cols + 1
          grid[count++] = a
          grid[count++] = b
          grid[count++] = a + 1
          grid[count++] = a + 1
          grid[count++] = b
          grid[count++] = b + 1
        }
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, grid, gl.STATIC_DRAW)
    }
    const { width, height } = canvas
    gl.viewport(0, 0, width, height)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.useProgram(pool)
    gl.enable(gl.DEPTH_TEST)
    gl.uniform2f(poolUniforms.size, w, 300)
    gl.uniform1f(poolUniforms.time, ribbon ? t * 0.38 : t)
    gl.uniform1i(poolUniforms.ribbon, ribbon ? 1 : 0)
    gl.uniform1f(poolUniforms.braid, braid)
    gl.uniform1i(poolUniforms.columns, cols)
    gl.uniform1i(poolUniforms.disturbed, wake?.active ? 1 : 0)
    if (wake?.active) {
      if (textureColumns !== wake.columns) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, wake.columns, wake.rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        textureColumns = wake.columns
      }
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        wake.columns,
        wake.rows,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        wake.texture(),
      )
    }
    gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 0)
    gl.disable(gl.DEPTH_TEST)
  }
  return {
    draw,
    // Conservative interior of shore() at the last displayed time. Omit the
    // narrow spray, outer lip and heartbeat bulge. No GPU readback on motion.
    covers(x: number, y: number, w: number, time: number, braid: number) {
      const { sin, cos, abs } = Math
      const a = x / w
      if (ribbon) {
        const t = time * 0.38
        if (a < 0.27 || a > 0.95) return false
        const envelope = sin((Math.PI * (a - 0.12)) / 0.87)
        const mid = 138 - 43 * a + 21 * (sin(8 * a + 0.57 * t) + 0.32 * sin(19 * a - 0.41 * t))
        const radius = envelope ** 0.61 * (20 + 59 * a + 10 * sin(0.49 * t + 13 * a))
        const offset = 6 * sin(0.033 * x - 0.52 * t + 0.021 * y) + 3 * cos(0.067 * x + 0.32 * t)
        const smooth = (n: number) => {
          const u = Math.max(0, Math.min(1, n))
          return u * u * (3 - 2 * u)
        }
        const fork =
          braid > 0
            ? braid * smooth((a - 0.35) / 0.2) * (1 - smooth((a - 0.7) / 0.19))
            : abs(braid) * smooth(envelope / 0.55) * smooth(((a - 0.56) * braid + 0.25) / 0.5)
        const split = 46 * fork * (0.9 + 0.1 * sin(17 * a - 0.38 * t))
        return (
          abs(y - mid + offset + split) < radius * (1 - 0.47 * fork) - 2 ||
          abs(y - mid - 50 * cos(10 * a - 0.48 * t) * (1 - fork) - split + offset * 0.71) <
            radius * (0.33 + 0.13 * fork) - 2
        )
      }
      const center = 150 + 12 * sin(0.011 * x) + 5 * sin(0.023 * x + 0.7) + 6 * cos(0.036 * x - 0.51 * time)
      const radius = 110 + 11 * sin(0.021 * x - 0.54 * time) + 6 * sin(0.051 * x - 0.35 * time)
      const edge =
        (a - 0.5) / 0.47 + 0.011 * sin(0.076 * y + 0.45 * time) + 0.014 * cos(0.038 * y - 0.37 * time)
      return edge ** 4 + ((y - center) / radius) ** 2 < 0.83
    },
    dispose() {
      gl.deleteTexture(texture)
      gl.deleteBuffer(buffer)
      gl.deleteProgram(pool)
    },
  }
}
