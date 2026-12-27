// The HTTP request every part of the backup makes: a dropped connection, a 5xx or a 429 is tried again with growing
// waits, and `read` consumes the body inside that, so a file cut off halfway is fetched again too. An error `read` makes
// with fatal() is final.
const WAITS = (process.env.STORAGE_BACKUP_WAITS || '2000,5000,15000,30000,60000,60000').split(',').map(Number);

export const fatal = (msg) => Object.assign(new Error(msg), { fatal: true });

export async function request(url, opts, read) {
  for (let i = 0; ; i++) {
    let why;
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(300_000) });
      if (res.status < 500 && res.status !== 429) return await read(res);
      why = `HTTP ${res.status} ${(await res.text()).slice(0, 200)}`;
    } catch (e) {
      if (e.fatal) throw e;
      why = `${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`;
    }
    if (i >= WAITS.length) throw new Error(why);
    await new Promise((r) => setTimeout(r, WAITS[i]));
  }
}

export async function inParallel(items, n, fn) {
  const queue = items.values();
  await Promise.all(Array.from({ length: n }, async () => { for (const item of queue) await fn(item); }));
}
