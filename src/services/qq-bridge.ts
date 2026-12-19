import { randomUUID } from 'node:crypto';
import { readdir, readFile, lstat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { buildConnectUrl } from '../channel/onebot.ts';
import { connect, type WsClient, type WsConnectOptions, type WsMessage } from '../channel/ws-client.ts';

export interface Binding { dir: string; uin: string }
export function localDir(dir: unknown): dir is string {
  return typeof dir === 'string' && isAbsolute(dir) && !/^[\\/]{2}|[\0\r\n]/.test(dir);
}

// Only explicit local forward WS listeners. A file is a hint, never proof of login.
async function endpoints(dir: string, expected?: string) {
  const found = new Map<string, string>();
  if (!localDir(dir)) return found;
  const dirs = basename(dir) === 'config' ? [dir] : [join(dir,'config'), join(dir,'data','config')];
  for (const folder of dirs) {
    const files = await readdir(folder).catch(() => []);
    for (const file of files.sort()) {
      const match = /^onebot(?:_(\d+))?\.json$/.exec(file);
      if (!match || (expected && match[1] && match[1] !== expected)) continue;
      try {
        const path = join(folder,file);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.size > 1024 * 1024) continue;
        const servers = JSON.parse(await readFile(path,'utf8'))?.networks?.wsServers;
        if (!Array.isArray(servers)) continue;
        for (const s of servers) {
          if (!s || s.enable === false || s.enabled === false ||
              !['127.0.0.1','localhost','0.0.0.0'].includes(s.host || '127.0.0.1')) continue;
          const port = Number(s.port);
          const route = s.path || '/';
          if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\/[\w./-]*$/.test(route)) continue;
          const url = buildConnectUrl('ws://127.0.0.1:'+port+route,s.accessToken ?? '');
          found.set(url, match[1] ?? '');
          if (found.size >= 16) return found;
        }
      } catch { /* incomplete or unavailable provider configuration */ }
    }
  }
  return found;
}

// Keep the verified socket for the adapter. Buffer events during verification only.
async function verify(url: string, expected: string, options: WsConnectOptions) {
  const ws = await connect(url,{...options,handshakeTimeoutMs:1800,closeTimeoutMs:300});
  try {
    const login = randomUUID(), status = randomUUID();
    const pending: WsMessage[] = [];
    let receive: ((m: WsMessage) => void) | undefined;
    let uin = '', nickname = '', online = false, eventId = '';
    await new Promise<void>((resolve,reject) => {
      const timer = setTimeout(fail,2500);
      function fail() { clearTimeout(timer); reject(new Error('账号核验失败')); }
      ws.onClose(fail);
      ws.onError(fail);
      ws.onMessage(m => {
        let p;
        try { p = JSON.parse(m.text); } catch { return; }
        if (!p) return;
        if (p.self_id != null || p.post_type) {
          const id = String(p.self_id ?? '');
          if (!id || (eventId && eventId !== id) || (uin && uin !== id) || (expected && expected !== id)) {
            ws.close(1008,'account changed');
            fail();
            return;
          }
          eventId = id;
        }
        if (receive) return receive(m);
        if (p.echo === login || p.echo === status) {
          if (p.retcode !== 0 || p.status !== 'ok') return fail();
          if (p.echo === login) {
            uin = String(p.data?.user_id);
            nickname = String(p.data?.nickname ?? '').slice(0,80);
            if (!/^[1-9]\d{0,15}$/.test(uin) || (expected && uin !== expected) ||
                (eventId && eventId !== uin)) return fail();
          } else {
            online = p.data?.online === true;
            if (!online) return fail();
          }
          if (uin && online) { clearTimeout(timer); resolve(); }
        } else if (p.post_type) {
          if (pending.length >= 64) return fail();
          pending.push(m);
        }
      });
      ws.sendJson({action:'get_login_info',params:{},echo:login});
      ws.sendJson({action:'get_status',params:{},echo:status});
    });
    if (!ws.isOpen) throw new Error('已断开');
    const socket: WsClient = {
      get isOpen() { return ws.isOpen; },
      send: v => ws.send(v), sendJson: v => ws.sendJson(v),
      onClose: cb => ws.onClose(cb), onError: cb => ws.onError(cb),
      setReadTimeoutMs: ms => ws.setReadTimeoutMs(ms), close: (c,r) => ws.close(c,r),
      onMessage(cb) {
        receive = cb;
        for (const m of pending.splice(0)) cb(m);
      },
    };
    return {socket,uin,nickname};
  } catch (e) { ws.close(); throw e; }
}

export async function discoverQQ(dir: string) {
  const rows = await Promise.all(Array.from(await endpoints(dir), async ([url,expected]) => {
    try {
      const {socket,uin,nickname} = await verify(url,expected,{});
      socket.close();
      return {dir,uin,nickname};
    } catch { return null; }
  }));
  return [...new Map(rows.filter(r => r !== null).map(r => [r.uin,r])).values()];
}

export async function connectQQ(binding: Binding, opts: WsConnectOptions): Promise<WsClient> {
  for (const [url] of await endpoints(binding.dir,binding.uin)) {
    try { return (await verify(url,binding.uin,opts)).socket; }
    catch { /* never include the token-bearing URL in errors */ }
  }
  throw new Error('QQ Bridge 未找到绑定的在线账号，请检查本地协议端');
}
