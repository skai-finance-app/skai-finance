"""Тестовый двойник Supabase для проверки синхронизации SKAI без настоящего проекта.

Повторяет только то, что использует SKAI:
  * Auth:  POST /auth/v1/signup, /auth/v1/token?grant_type=password|refresh_token, /auth/v1/logout
  * REST:  GET /rest/v1/sync_records (select, rev=gt.N, deleted=eq.false, order, limit, Prefer: count=exact)
           POST /rest/v1/rpc/push_records  — та же логика, что в SQL (last-writer-wins,
           обрезка времени из будущего, допустимые разделы, лимит пачки)
  * «RLS»: каждый пользователь видит только свои строки.
Служебное (только для тестов): /mock/reset, /mock/expire, /mock/fail?n=N, /mock/state, /mock/confirm?on=1

Данные — только в памяти. Слушает 127.0.0.1:54321 (порт локального Supabase).
Это НЕ замена проверки на настоящем проекте: SQL и RLS проверяются там отдельно.
"""
import base64
import json
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT = 54321
ANON_KEY = "sb_publishable_mocklocaltestkey_000000"
STORES = {"accounts", "transactions", "categories", "goals", "goal_entries", "budgets", "subscriptions",
          "montazh_items", "montazh_periods", "montazh_matches", "_meta"}

lock = threading.Lock()
S = {}


def reset():
    S.clear()
    S.update(users={}, tokens={}, refresh={}, records={}, rev=0, fail=0, confirm=False, ttl=3600)


reset()


def iso_parse(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def b64(d):
    return base64.urlsafe_b64encode(json.dumps(d).encode()).decode().rstrip("=")


def issue(user):
    exp = int(time.time()) + S["ttl"]
    access = f"{b64({'alg': 'none'})}.{b64({'sub': user['id'], 'email': user['email'], 'role': 'authenticated', 'exp': exp})}.{secrets.token_hex(8)}"
    rt = secrets.token_hex(16)
    S["tokens"][access] = (user["id"], exp)
    S["refresh"][rt] = user["id"]
    return {"access_token": access, "token_type": "bearer", "expires_in": S["ttl"], "expires_at": exp,
            "refresh_token": rt, "user": {"id": user["id"], "email": user["email"]}}


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", self.headers.get("Origin") or "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "apikey,authorization,content-type,prefer,x-client-info")
        self.send_header("Access-Control-Expose-Headers", "content-range")

    def reply(self, code, body=None, headers=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}") if n else {}

    def user(self):
        auth = self.headers.get("Authorization", "")
        tok = auth[7:] if auth.startswith("Bearer ") else ""
        hit = S["tokens"].get(tok)
        if not hit or hit[1] < time.time():
            return None
        return hit[0]

    def guard(self):
        if self.path.startswith("/mock/"):
            return True
        if self.headers.get("apikey") != ANON_KEY:
            self.reply(401, {"message": "Invalid API key"})
            return False
        if S["fail"] > 0:
            S["fail"] -= 1
            self.reply(503, {"message": "service unavailable (mock)"})
            return False
        return True

    def do_GET(self):
        with lock:
            if not self.guard():
                return
            u = urlparse(self.path)
            q = parse_qs(u.query)
            if u.path == "/mock/state":
                return self.reply(200, {"users": len(S["users"]), "records": len(S["records"]), "rev": S["rev"]})
            if u.path == "/mock/reset":
                reset()
                return self.reply(200, {"ok": True})
            if u.path == "/mock/expire":
                for k, (uid, _) in list(S["tokens"].items()):
                    S["tokens"][k] = (uid, 0)
                return self.reply(200, {"ok": True})
            if u.path == "/mock/fail":
                S["fail"] = int(q.get("n", ["1"])[0])
                return self.reply(200, {"ok": True})
            if u.path == "/mock/confirm":
                S["confirm"] = q.get("on", ["1"])[0] == "1"
                return self.reply(200, {"ok": True})
            if u.path == "/mock/dump":
                uid = next((x["id"] for x in S["users"].values() if x["email"] == q.get("email", [""])[0]), None)
                rows = [dict(r, store=k[1], id=k[2]) for k, r in S["records"].items() if k[0] == uid]
                return self.reply(200, rows)
            if u.path == "/rest/v1/sync_records":
                uid = self.user()
                if not uid:
                    return self.reply(401, {"message": "JWT expired"})
                rows = [dict(r, store=k[1], id=k[2]) for k, r in S["records"].items() if k[0] == uid]
                rev_gt = q.get("rev", ["gt.-1"])[0]
                if rev_gt.startswith("gt."):
                    rows = [r for r in rows if r["rev"] > int(rev_gt[3:])]
                if q.get("deleted", [""])[0] == "eq.false":
                    rows = [r for r in rows if not r["deleted"]]
                rows.sort(key=lambda r: r["rev"])
                total = len(rows)
                limit = int(q.get("limit", ["1000"])[0])
                rows = rows[:limit]
                cols = q.get("select", ["*"])[0].split(",")
                if cols != ["*"]:
                    rows = [{c: r.get(c) for c in cols} for r in rows]
                headers = {}
                if "count=exact" in (self.headers.get("Prefer") or ""):
                    headers["Content-Range"] = f"0-{max(0, len(rows) - 1)}/{total}"
                return self.reply(200, rows, headers)
            self.reply(404, {"message": "not found"})

    def do_POST(self):
        with lock:
            if not self.guard():
                return
            u = urlparse(self.path)
            q = parse_qs(u.query)
            b = self.body()
            if u.path == "/auth/v1/signup":
                email = (b.get("email") or "").lower()
                if email in S["users"]:
                    return self.reply(422, {"msg": "User already registered"})
                if len(b.get("password") or "") < 8:
                    return self.reply(422, {"msg": "Password should be at least 8 characters"})
                user = {"id": secrets.token_hex(16), "email": email, "password": b["password"], "confirmed": not S["confirm"]}
                S["users"][email] = user
                if S["confirm"]:
                    return self.reply(200, {"id": user["id"], "email": email})
                return self.reply(200, issue(user))
            if u.path == "/auth/v1/token":
                gt = q.get("grant_type", [""])[0]
                if gt == "password":
                    user = S["users"].get((b.get("email") or "").lower())
                    if not user or user["password"] != b.get("password"):
                        return self.reply(400, {"error_description": "Invalid login credentials"})
                    if not user["confirmed"]:
                        return self.reply(400, {"error_description": "Email not confirmed"})
                    return self.reply(200, issue(user))
                if gt == "refresh_token":
                    uid = S["refresh"].pop(b.get("refresh_token"), None)
                    if not uid:
                        return self.reply(400, {"error_description": "Invalid Refresh Token"})
                    user = next(x for x in S["users"].values() if x["id"] == uid)
                    return self.reply(200, issue(user))
                return self.reply(400, {"error_description": "bad grant"})
            if u.path == "/auth/v1/logout":
                auth = self.headers.get("Authorization", "")
                S["tokens"].pop(auth[7:], None)
                return self.reply(204)
            if u.path == "/rest/v1/rpc/push_records":
                uid = self.user()
                if not uid:
                    return self.reply(401, {"message": "JWT expired"})
                recs = b.get("p_records")
                if not isinstance(recs, list) or len(recs) > 500:
                    return self.reply(400, {"message": "bad batch"})
                device = (b.get("p_device") or "")[:64]
                now = datetime.now(timezone.utc)
                # как в Postgres: вся пачка в одной транзакции — сначала проверка
                for r in recs:
                    if r.get("store") not in STORES:
                        return self.reply(400, {"message": "violates check constraint sync_store_known"})
                    if not (1 <= len(r.get("id") or "") <= 100):
                        return self.reply(400, {"message": "violates check constraint sync_id_len"})
                    if not r.get("deleted") and r.get("data") is None:
                        return self.reply(400, {"message": "violates check constraint sync_data_or_deleted"})
                    if r.get("data") is not None and len(json.dumps(r["data"])) >= 65536:
                        return self.reply(400, {"message": "violates check constraint sync_data_size"})
                n = 0
                for r in recs:
                    ts = min(iso_parse(r["changed_at"]), now + timedelta(minutes=1))
                    key = (uid, r["store"], r["id"])
                    old = S["records"].get(key)
                    if old and not ts > iso_parse(old["changed_at"]):
                        continue
                    S["rev"] += 1
                    deleted = bool(r.get("deleted"))
                    S["records"][key] = {"data": None if deleted else r.get("data"), "deleted": deleted,
                                         "changed_at": ts.isoformat(), "device_id": device, "rev": S["rev"]}
                    n += 1
                return self.reply(200, n)
            self.reply(404, {"message": "not found"})


if __name__ == "__main__":
    print(f"Mock Supabase: http://127.0.0.1:{PORT}  key={ANON_KEY}")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
