"""Offline provider and callback tests. No real account or GitHub token."""
import base64
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ingress'))
import github_login as app


class LoginTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.app = app.GithubLogin('https://ci.example.org', 'example', 'synthetic', 123, self.directory)
        self.cookies = ''

    def visit(self, path, query='', site='same-origin'):
        got = []
        self.app(dict(PATH_INFO=path, HTTP_HOST='ci.example.org', REQUEST_METHOD='GET', HTTP_COOKIE=self.cookies,
                      HTTP_SEC_FETCH_SITE=site, QUERY_STRING=query), lambda status, headers: got.extend(headers))
        return dict(got)

    def begin(self):
        result = self.visit(app.START)
        self.cookies = result['Set-Cookie'].split(';')[0]
        dest = urlsplit(result['Location'])
        self.assertEqual(dest.netloc, 'github.com')
        args = parse_qs(dest.query)
        self.assertEqual(args['code_challenge_method'], ['S256'])
        self.assertEqual(args['redirect_uri'], ['https://ci.example.org/auth/github/callback'])
        self.challenge = args['code_challenge'][0]
        return 'state=' + args['state'][0] + '&code=fake'

    def test_roundtrip(self):
        query = self.begin()
        def mock_send(_, request, **kwargs):
            self.assertFalse(kwargs.get('allow_redirects', True))
            reply = requests.Response()
            reply.status_code = 200
            if request.method == 'POST':
                self.assertEqual(request.url, 'https://github.com/login/oauth/access_token')
                form = parse_qs(request.body)
                self.assertEqual(form['code'], ['fake'])
                self.assertEqual(form['client_secret'], ['synthetic'])
                verifier = form['code_verifier'][0]
                self.assertEqual(base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('='), self.challenge)
                reply._content = b'{"access_token":"synthetic-user","token_type":"bearer"}'
            else:
                self.assertEqual(request.url, 'https://api.github.com/user')
                self.assertEqual(request.headers['Authorization'], 'Bearer synthetic-user')
                reply._content = b'{"id":123,"type":"User"}'
            return reply
        with patch.object(requests.Session, 'send', mock_send):
            response = self.visit(app.CALLBACK, query, 'cross-site')
        self.assertEqual(response['Location'], '/#github-return')
        cookie = response['Set-Cookie']
        self.assertIn('HttpOnly; Secure; SameSite=Strict', cookie)
        token = cookie.split(';')[0].split('=')[1]
        file = self.directory / hashlib.sha256(('danube-check-session-v1:' + token).encode()).hexdigest()
        self.assertEqual(file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(file.read_text())['user'], 123)
        self.assertEqual(self.visit(app.CALLBACK, query)['Location'], '/#github-denied')

    def test_binding_and_denial(self):
        self.assertEqual(self.visit(app.START, site='cross-site')['Location'], '/#github-denied')
        query = self.begin()
        with patch.object(app, 'identity', return_value=124) as provider:
            for malformed in [query + '&code=extra', 'state=no&code=fake', query + '&error=denied']:
                self.assertEqual(self.visit(app.CALLBACK, malformed)['Location'], '/#github-denied')
            provider.assert_not_called()
            self.assertEqual(self.visit(app.CALLBACK, query)['Location'], '/#github-denied')
            provider.assert_called_once()
        self.assertEqual(list(self.directory.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
