import {GATYUSHA_TOKEN_KEY as TOKEN_KEY} from "./browser-storage";
export const AUTH_CHANGED_EVENT="gatyusha-auth-changed";
const COOKIE_MAX_AGE = 7 * 24 * 60 * 60; // 7 天（秒）

export interface CurrentUser {
  id: string;
  name: string;
  username: string;
  email: string;
  avatar: string;
  role: string;
}

export const auth = {
  getToken(): string | null {
    if (typeof window === "undefined") return null;
    // Mock demo：无真实登录，返回一个假 token 让路由守卫放行、直接进主界面。
    return localStorage.getItem(TOKEN_KEY) ?? (process.env.NEXT_PUBLIC_MOCK === "1" ? "mock-demo" : null);
  },

  getRememberedUsername():string {
    if(typeof window==="undefined")return "Gatyusha";
    try{return localStorage.getItem("gatyusha_last_username")||"Gatyusha";}catch{return "Gatyusha";}
  },

  setToken(token: string): void {
    localStorage.setItem(TOKEN_KEY, token);
    // 同步写 cookie，供 Next.js middleware 服务端读取
    document.cookie = `${TOKEN_KEY}=${encodeURIComponent(token)}; path=/; max-age=${COOKIE_MAX_AGE}; SameSite=Lax`;
    const username=this.getCurrentUser()?.username;
    if(username)try{localStorage.setItem("gatyusha_last_username",username);}catch{}
    window.dispatchEvent(new Event(AUTH_CHANGED_EVENT));
  },

  clearToken(): void {
    localStorage.removeItem(TOKEN_KEY);
    document.cookie = `${TOKEN_KEY}=; path=/; max-age=0`;
    window.dispatchEvent(new Event(AUTH_CHANGED_EVENT));
  },

  // 从 JWT payload 的 sub 字段解析当前用户，仅用于展示，不做签名验证。
  getCurrentUser(): CurrentUser | null {
    const token = this.getToken();
    if (!token) return null;
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      // base64url → base64
      const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")),c=>c.charCodeAt(0))));
      const rawUsername: string = payload.sub ?? "Gatyusha";
      const username = rawUsername;
      return { id: "1", name: username, username, email: "", avatar: "", role: "operator" };
    } catch {
      return null;
    }
  },
};
