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
    S.update(users={}, tokens={}, refresh={}, records={}, rev=0, fail=0, confirm=False, ttl=3600,
             devices={}, events=[])


# ---------- Банковские события (копия логики migrations/0002_bank_observation.sql) ----------
import hashlib
import re
import uuid

BANKS = {"uzum", "payme", "kapitalbank"}
KINDS = {"purchase", "transfer_out", "transfer_in", "income", "refund", "cashback", "fee", "declined", "unparsed"}
SECRET_WORD = re.compile(r"(^|[^a-zA-Zа-яА-ЯёЁ])([кК][оО][дД]|[kK][oO][dD][iI]?|[pP][aA][rR][oO][lL]|[пП][аА][рР][оО][лЛ][ьЬ]"
                         r"|[oO][tT][pP]|[cC][oO][dD][eE]|[pP][iI][nN]|[cC][vV][vV])([^a-zA-Zа-яА-ЯёЁ]|$)")


def direction(kind):
    if kind in ("purchase", "transfer_out", "fee"):
        return "out"
    if kind in ("transfer_in", "income", "refund", "cashback"):
        return "in"
    return None


def device_by_token(token):
    if not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{64}", token):
        return None
    h = hashlib.sha256(token.encode()).hexdigest()
    return next((d for d in S["devices"].values() if d["token_hash"] == h and not d["revoked_at"]), None)


def ingest_one(dev, e):
    eid = e.get("event_id")
    rej = lambda reason: {"event_id": eid, "status": "rejected", "reason": reason}
    if not isinstance(eid, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,64}", eid):
        return rej("event_id")
    try:
        occ = iso_parse(e.get("occurred_at"))
    except Exception:
        return rej("format")
    now = datetime.now(timezone.utc)
    if occ < now - timedelta(days=30) or occ > now + timedelta(minutes=5):
        return rej("occurred_at")
    amount = e.get("amount")
    if amount is not None and (isinstance(amount, bool) or not isinstance(amount, (int, float)) or amount != int(amount)):
        return rej("amount")
    amount = int(amount) if amount is not None else None
    kind, bank, ch, cur = e.get("op_kind"), e.get("bank"), e.get("channel"), e.get("currency")
    card = e.get("card_last4") or None
    cp = (e.get("counterparty") or "")[:200]
    cp = re.sub(r"[\x00-\x1f\x7f]", " ", cp).strip() or None
    if cp:
        cp = re.sub(r"([0-9][ -]?){5,}", "•••", cp)
        if SECRET_WORD.search(cp):
            cp = None
        cp = cp[:80] if cp else None
    if any(x["device_id"] == dev["id"] and x["event_id"] == eid for x in S["events"]):
        return {"event_id": eid, "status": "duplicate_delivery"}
    ok = (ch in ("push", "sms") and bank in BANKS and kind in KINDS
          and (amount is None or 0 < amount < 10 ** 15) and (cur is None or cur in ("UZS", "USD", "RUB"))
          and (card is None or re.fullmatch(r"[0-9]{4}", str(card)))
          and (kind == "unparsed" or (amount is not None and cur is not None)))
    if not ok:
        return rej("fields")
    group = None
    if kind != "unparsed" and direction(kind):
        cands = [b for b in S["events"] if b["user_id"] == dev["user_id"] and b["is_primary"]
                 and b["amount"] == amount and b["currency"] == cur and direction(b["op_kind"]) == direction(kind)
                 and abs((iso_parse(b["occurred_at"]) - occ).total_seconds()) <= 600
                 and (b["card_last4"] is None or card is None or b["card_last4"] == card)
                 and not any(m["group_id"] == b["id"] and m["bank"] == bank and m["channel"] == ch for m in S["events"])]
        cands.sort(key=lambda b: abs((iso_parse(b["occurred_at"]) - occ).total_seconds()))
        group = cands[0]["id"] if cands else None
    nid = str(uuid.uuid4())
    S["events"].append({"id": nid, "user_id": dev["user_id"], "device_id": dev["id"], "event_id": eid, "channel": ch,
                        "bank": bank, "op_kind": kind, "amount": amount, "currency": cur, "card_last4": card,
                        "counterparty": cp, "parser_version": str(e.get("parser_version") or "")[:20],
                        "occurred_at": occ.isoformat(), "received_at": now.isoformat(), "status": "observed",
                        "group_id": group or nid, "is_primary": group is None, "tx_id": None})
    return {"event_id": eid, "status": "merged" if group else "accepted"}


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
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PATCH,OPTIONS")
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
            if u.path == "/mock/bank_dump":
                return self.reply(200, {"devices": list(S["devices"].values()), "events": S["events"]})
            if u.path in ("/rest/v1/devices", "/rest/v1/bank_events"):
                uid = self.user()
                if not uid:
                    return self.reply(401, {"message": "permission denied"})
                if u.path == "/rest/v1/devices":
                    rows = [d for d in S["devices"].values() if d["user_id"] == uid]
                    if q.get("revoked_at", [""])[0] == "is.null":
                        rows = [d for d in rows if not d["revoked_at"]]
                    rows.sort(key=lambda d: d["created_at"])
                else:
                    rows = sorted([x for x in S["events"] if x["user_id"] == uid], key=lambda x: x["occurred_at"], reverse=True)
                    rows = rows[:int(q.get("limit", ["1000"])[0])]
                cols = q.get("select", ["*"])[0].split(",")
                return self.reply(200, [{c: r.get(c) for c in cols} for r in rows] if cols != ["*"] else rows)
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
            if u.path == "/rest/v1/rpc/create_device":
                uid = self.user()
                if not uid:
                    return self.reply(401, {"message": "not authenticated"})
                name = str(b.get("p_name") or "").strip()[:60]
                if not name:
                    return self.reply(400, {"message": "Укажите название телефона"})
                if sum(1 for d in S["devices"].values() if d["user_id"] == uid and not d["revoked_at"]) >= 5:
                    return self.reply(400, {"message": "Подключено уже 5 телефонов — отключите ненужный"})
                tok = secrets.token_hex(32)
                did = str(uuid.uuid4())
                S["devices"][did] = {"id": did, "user_id": uid, "name": name, "token_hash": hashlib.sha256(tok.encode()).hexdigest(),
                                     "created_at": datetime.now(timezone.utc).isoformat(), "last_seen_at": None, "revoked_at": None,
                                     "app_version": None, "notif_access": None, "queue_size": None}
                return self.reply(200, tok)
            if u.path in ("/rest/v1/rpc/bank_ingest", "/rest/v1/rpc/bank_device_ping"):
                dev = device_by_token(b.get("p_token"))
                if not dev:
                    return self.reply(403, {"code": "28000", "message": "unauthorized"})
                if u.path.endswith("bank_device_ping"):
                    st = b.get("p_status") or {}
                    dev["last_seen_at"] = datetime.now(timezone.utc).isoformat()
                    if "app_version" in st: dev["app_version"] = str(st["app_version"])[:20]
                    if isinstance(st.get("notif_access"), bool): dev["notif_access"] = st["notif_access"]
                    if isinstance(st.get("queue_size"), (int, float)): dev["queue_size"] = max(0, min(100000, int(st["queue_size"])))
                    return self.reply(200, {"ok": True, "device": dev["name"]})
                evs = b.get("p_events")
                if not isinstance(evs, list) or len(evs) > 50:
                    return self.reply(200, {"error": "bad_batch"})
                hour_ago = datetime.now(timezone.utc) - timedelta(hours=1)
                if sum(1 for x in S["events"] if x["device_id"] == dev["id"] and iso_parse(x["received_at"]) > hour_ago) + len(evs) > 300:
                    return self.reply(200, {"error": "rate_limited"})
                res = [ingest_one(dev, e) if isinstance(e, dict) else {"status": "rejected", "reason": "format"} for e in evs]
                dev["last_seen_at"] = datetime.now(timezone.utc).isoformat()
                return self.reply(200, {"results": res})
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


def do_PATCH(self):
    with lock:
        if not self.guard():
            return
        u = urlparse(self.path)
        q = parse_qs(u.query)
        b = self.body()
        uid = self.user()
        if u.path != "/rest/v1/devices" or not uid:
            return self.reply(401, {"message": "permission denied"})
        if set(b) - {"name", "revoked_at"}:
            return self.reply(403, {"code": "42501", "message": "permission denied for table devices"})
        did = q.get("id", [""])[0].removeprefix("eq.")
        d = S["devices"].get(did)
        if d and d["user_id"] == uid:   # RLS: чужие строки просто не находятся
            d.update(b)
        return self.reply(204)


H.do_PATCH = do_PATCH


if __name__ == "__main__":
    print(f"Mock Supabase: http://127.0.0.1:{PORT}  key={ANON_KEY}")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
