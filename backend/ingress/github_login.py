"""Optional GitHub OAuth ingress. Run one bounded WSGI worker behind TLS.

Only an expiring assertion crosses into the controller. No GitHub token,
member key, installation bearer or repository credential crosses that boundary.
"""
import hashlib
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs

from authlib.integrations.requests_client import OAuth2Session

START = '/auth/github/start'
CALLBACK = '/auth/github/callback'
FLOW = '__Host-danube-oauth'
SESSION = '__Host-danube-check'


def identity(client, code, verifier):
    client.fetch_token('https://github.com/login/oauth/access_token', code=code,
                       code_verifier=verifier, grant_type='authorization_code',
                       headers={'Accept': 'application/json'}, timeout=(3, 8), allow_redirects=False)
    response = client.get('https://api.github.com/user', timeout=(3, 8), allow_redirects=False)
    if response.status_code != 200:
        raise ValueError('identity unavailable')
    profile = response.json()
    if profile.get('type') != 'User' or type(profile.get('id')) is not int or profile['id'] <= 0:
        raise ValueError('invalid user')
    return profile['id']


class GithubLogin:
    def __init__(self, origin, client_id, secret, uid, grants):
        if not re.fullmatch(r'https://[a-z0-9.-]+', origin) or not client_id or not secret or uid <= 0:
            raise ValueError('invalid provider settings')
        self.origin, self.client_id, self.secret = origin, client_id, secret
        self.uid, self.grants = uid, grants
        self.pending = {}
        self.lock = threading.Lock()

    def client(self):
        client = OAuth2Session(self.client_id, self.secret, redirect_uri=self.origin + CALLBACK,
                               token_endpoint_auth_method='client_secret_post', code_challenge_method='S256')
        client.trust_env = False
        return client

    def start(self):
        browser, state, verifier = (secrets.token_urlsafe(32) for _ in range(3))
        with self.client() as client:
            url, _ = client.create_authorization_url('https://github.com/login/oauth/authorize',
                                                     state=state, code_verifier=verifier, allow_signup='false')
        with self.lock:
            now = time.monotonic()
            self.pending = {k: v for k, v in self.pending.items() if v[0] > now}
            if len(self.pending) >= 128:
                raise ValueError('capacity')
            self.pending[browser] = (now + 300, state, verifier)
        return url, f'{FLOW}={browser}; Path=/; Max-Age=300; HttpOnly; Secure; SameSite=Lax'

    def callback(self, query, cookies):
        values = parse_qs(query, keep_blank_values=True, max_num_fields=6, strict_parsing=True)
        matches = [p.strip().partition('=')[2] for p in cookies.split(';') if p.strip().startswith(FLOW + '=')]
        if len(matches) != 1 or len(values.get('code', [])) != 1 or len(values.get('state', [])) != 1 or 'error' in values:
            raise ValueError('invalid callback')
        browser = matches[0]
        code = values['code'][0]
        if not re.fullmatch(r'[A-Za-z0-9._-]{1,256}', code):
            raise ValueError('invalid code')
        with self.lock:
            expiry, state, verifier = self.pending[browser]
            if time.monotonic() >= expiry or not secrets.compare_digest(state, values['state'][0]):
                raise ValueError('unexpected state')
            del self.pending[browser]
        with self.client() as client:
            uid = identity(client, code, verifier)
        if uid != self.uid:
            raise ValueError('not mapped')
        token = secrets.token_hex(32)
        name = hashlib.sha256(('danube-check-session-v1:' + token).encode()).hexdigest()
        now = time.time_ns()
        with self.lock:
            for old in self.grants.iterdir():
                if re.fullmatch('[a-f0-9]{64}', old.name):
                    try:
                        if now - old.stat().st_mtime_ns >= 60_000_000_000:
                            old.unlink(missing_ok=True)
                    except FileNotFoundError:
                        pass
            with os.fdopen(os.open(self.grants / name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as f:
                json.dump({'user': uid, 'origin': self.origin, 'issued': now}, f)
        return '/#github-return', f'{SESSION}={token}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Strict'

    def __call__(self, env, respond):
        headers = [('Cache-Control', 'no-store'), ('Referrer-Policy', 'no-referrer'),
                   ('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")]
        try:
            if env['REQUEST_METHOD'] != 'GET' or 'https://' + env['HTTP_HOST'] != self.origin:
                raise ValueError('invalid origin')
            if env['PATH_INFO'] == START and env.get('HTTP_SEC_FETCH_SITE') == 'same-origin' and not env['QUERY_STRING']:
                url, cookie = self.start()
            elif env['PATH_INFO'] == CALLBACK:
                url, cookie = self.callback(env['QUERY_STRING'], env.get('HTTP_COOKIE', ''))
                headers.append(('Set-Cookie', f'{FLOW}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax'))
            else:
                raise ValueError('unexpected request')
            headers.append(('Set-Cookie', cookie))
        except Exception:
            # Never log codes, tokens, cookies, provider error bodies or callback URLs.
            url = '/#github-denied'
        respond('303 See Other', headers + [('Location', url), ('Content-Length', '0')])
        return [b'']


def create():
    secret = (Path(os.environ['CREDENTIALS_DIRECTORY']) / 'github-client').read_text().strip()
    return GithubLogin(os.environ['DANUBE_CHECK_ORIGIN'], os.environ['GITHUB_CLIENT_ID'], secret,
                       int(os.environ['GITHUB_USER_ID']), Path('/run/danube-grants'))
