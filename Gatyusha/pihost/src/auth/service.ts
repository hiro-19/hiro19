/**
 * 鉴权：
 * - JWT key：文件内可打印字符（≥32），不足则生成 43 位 base64url（ASCII，UTF-8 往返无损），0600。
 * - signJWT：HS256，sub=当前管理员用户名，iat=now，exp=now+7d；verify 校验签名与有效期。
 * - token 提取顺序：Authorization: Bearer → cookie `gatyusha_token` → ?token=（SSE 用）。
 * - POST /api/auth/change-password {old_password,new_password}：需 token + 当前密码。
 * 差异（ADR）：口令哈希 scrypt 代替 bcrypt（内部实现，API 行为等价）。
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";

const PASS_KEY = "auth.admin_pass_hash";
const USER_KEY = "auth.admin_username";
function normalizeUsername(value:string){return value.trim().normalize("NFC");}
function validUsername(value:string){return /^[\p{L}\p{N}_.@-]{2,48}$/u.test(value);}
export const GATYUSHA_USERNAME = "Gatyusha";
export const TOKEN_TTL_SECONDS = 7 * 24 * 3600;
const MIN_PASSWORD_LEN = 8;

function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(pw, salt, 32).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(pw: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const calc = scryptSync(pw, salt, 32).toString("hex");
  return timingSafeEqual(Buffer.from(calc), Buffer.from(hash));
}

export class AuthService {
  private jwtKey: Buffer | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly keyPath: string,
  ) {}

  /** 对照 loadJWTKey：读文件（trim 后 ≥32 可打印字符）；否则生成并写盘（0600）。 */
  private async key(): Promise<Buffer> {
    if (this.jwtKey) return this.jwtKey;
    let stored = "";
    try {
      stored = (await readFile(this.keyPath, "utf8")).trim();
    } catch {
      // 不存在 → 生成
    }
    if (stored.length >= 32) {
      this.jwtKey = Buffer.from(stored, "utf8");
      return this.jwtKey;
    }
    const generated = randomBytes(32).toString("base64url"); // 43 位 ASCII，往返无损
    await writeFile(this.keyPath, generated, { mode: 0o600 });
    this.jwtKey = Buffer.from(generated, "utf8");
    return this.jwtKey;
  }

  async username():Promise<string>{
    const r=await this.pool.query("SELECT value FROM app_settings WHERE key=$1",[USER_KEY]);
    return String(r.rows[0]?.value??"").trim()||GATYUSHA_USERNAME;
  }

  async initialized(): Promise<boolean> {
    const r = await this.pool.query("SELECT value FROM app_settings WHERE key=$1", [PASS_KEY]);
    return (r.rowCount ?? 0) > 0 && String(r.rows[0]?.value ?? "") !== "";
  }

  async init(password: string,username:string=GATYUSHA_USERNAME): Promise<{ ok: true; token: string } | { ok: false; status: number; error: string }> {
    username=normalizeUsername(username);
    if(!validUsername(username))return {ok:false,status:400,error:"用户名需为 2–48 位，可用中文、字母、数字和 . _ @ -"};
    if (password.length < MIN_PASSWORD_LEN) {
      return { ok: false, status: 400, error: `密码至少 ${MIN_PASSWORD_LEN} 位` };
    }
    const r = await this.pool.query(
      `WITH first_password AS (
        INSERT INTO app_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING RETURNING key
       ), account AS (
        INSERT INTO app_settings(key,value) SELECT $3,$4 FROM first_password
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now() RETURNING key
       ) SELECT key FROM first_password`,
      [PASS_KEY, hashPassword(password),USER_KEY,username],
    );
    if ((r.rowCount ?? 0) === 0) return { ok: false, status: 403, error: "密码已设置" };
    return { ok: true, token: await this.signToken() };
  }

  async login(username: string, password: string): Promise<{ ok: true; token: string } | { ok: false; status: number; error: string }> {
    username=normalizeUsername(username);
    const current=await this.username();
    if(username!==current)return {ok:false,status:401,error:"用户名或密码错误"};
    const r = await this.pool.query("SELECT value FROM app_settings WHERE key=$1", [PASS_KEY]);
    const stored = String(r.rows[0]?.value ?? "");
    if (!stored) return { ok: false, status: 403, error: "密码未初始化，请先设置密码" };
    if (!verifyPassword(password, stored)) return { ok: false, status: 401, error: "用户名或密码错误" };
    return { ok: true, token: await this.signToken() };
  }

  async changeUsername(username:string,password:string):Promise<{ok:true;username:string;token:string}|{ok:false;status:number;error:string}>{
    username=normalizeUsername(username);
    if(!validUsername(username))return {ok:false,status:400,error:"用户名需为 2–48 位，可用中文、字母、数字和 . _ @ -"};
    const c=await this.pool.connect();
    try{
      await c.query("BEGIN");
      const r=await c.query("SELECT value FROM app_settings WHERE key=$1 FOR UPDATE",[PASS_KEY]);
      const stored=String(r.rows[0]?.value??"");
      if(!stored){await c.query("ROLLBACK");return {ok:false,status:403,error:"账户尚未初始化"};}
      if(!verifyPassword(password,stored)){await c.query("ROLLBACK");return {ok:false,status:400,error:"当前密码错误"};}
      await c.query("INSERT INTO app_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()",[USER_KEY,username]);
      await c.query("COMMIT");
    }catch(error){await c.query("ROLLBACK");throw error;}finally{c.release();}
    return {ok:true,username,token:await this.signToken(TOKEN_TTL_SECONDS,username)};
  }

  /** 对照 authChangePassword：需 token（由路由层校验后进入）+ 当前密码正确 */
  async changePassword(oldPassword: string, newPassword: string): Promise<{ ok: true; token: string } | { ok: false; status: number; error: string }> {
    if (newPassword === "") return { ok: false, status: 400, error: "新密码不能为空" };
    if (newPassword.length < MIN_PASSWORD_LEN) {
      return { ok: false, status: 400, error: `密码至少 ${MIN_PASSWORD_LEN} 位` };
    }
    const r = await this.pool.query("SELECT value FROM app_settings WHERE key=$1", [PASS_KEY]);
    const stored = String(r.rows[0]?.value ?? "");
    if (!stored) return { ok: false, status: 403, error: "密码未初始化，请先设置密码" };
    if (!verifyPassword(oldPassword, stored)) return { ok: false, status: 401, error: "当前密码错误" };
    await this.pool.query(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()",
      [PASS_KEY, hashPassword(newPassword)],
    );
    return { ok: true, token: await this.signToken() };
  }

  private async signToken(ttlSeconds: number = TOKEN_TTL_SECONDS,subject?:string): Promise<string> {
    const key = await this.key();
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ sub: subject??await this.username(), iat: now, exp: now + ttlSeconds })).toString("base64url");
    const sig = createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url");
    return `${header}.${payload}.${sig}`;
  }

  /** true=有效且未过期（对照 verifyJWT） */
  async verifyToken(token: string): Promise<boolean> {
    const [header, payload, sig] = token.split(".");
    if (!header || !payload || !sig) return false;
    const expect = createHmac("sha256", await this.key()).update(`${header}.${payload}`).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expect);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
    try {
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: number };
      return typeof claims.exp === "number" && claims.exp > Math.floor(Date.now() / 1000);
    } catch {
      return false;
    }
  }

  /** 测试钩子：签发已过期 token（负 ttl） */
  async signTokenForTest(ttlSeconds: number): Promise<string> {
    return this.signToken(ttlSeconds);
  }
}

/** 对照 extractToken：Bearer 头 → gatyusha_token cookie → ?token= */
export function extractToken(headers: { authorization?: string; cookie?: string }, queryToken: string | null): string {
  const h = headers.authorization ?? "";
  if (h.startsWith("Bearer ")) return h.slice("Bearer ".length);
  const cookies = Object.fromEntries(
    (headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => {
        const i = c.indexOf("=");
        return i === -1 ? [c, ""] : [c.slice(0, i), c.slice(i + 1)];
      }),
  );
  if (cookies["gatyusha_token"]) return cookies["gatyusha_token"];
  return queryToken ?? "";
}

export function authKeyPath(dataDir: string): string {
  return path.join(dataDir, "jwt.key");
}
