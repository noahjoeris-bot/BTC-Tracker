import crypto from 'crypto';
import { getExchangeAdapter, SUPPORTED_EXCHANGES } from '@/lib/exchanges';
import { joinOkxSecret } from '@/lib/exchanges/okx-credentials';

const SECRET = 'SECRETKEY';
const PASSPHRASE = 'pa:ss phrase!';

type Reply = { status?: number; body: unknown };
type Handler = (url: URL, headers: Record<string, string>) => Reply;

const ok = (data: unknown[] = []): Reply => ({ body: { code: '0', msg: '', data } });
const fail = (code: string, msg: string, status = 401): Reply => ({ status, body: { code, msg } });

let requests: { url: URL; headers: Record<string, string> }[];
const realFetch = global.fetch;

function mockOkx(handler: Handler) {
  requests = [];
  global.fetch = (async (input: string, init: { headers: Record<string, string> }) => {
    const url = new URL(input);
    requests.push({ url, headers: init.headers });
    const { status = 200, body } = handler(url, init.headers);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

/** Serve a fixed history from the global host */
function mockHistory(fills: unknown[], converts: unknown[] = [], simpleTrades: unknown[] = []) {
  mockOkx((url) => {
    if (url.pathname.endsWith('/fills-history')) return ok(fills);
    if (url.pathname.endsWith('/convert/history')) return ok(converts);
    if (url.pathname.endsWith('/bills-archive')) return ok(simpleTrades);
    return ok([{}]);
  });
}

function createAdapter(apiSecret = joinOkxSecret(SECRET, PASSPHRASE)) {
  const adapter = getExchangeAdapter('OKX', { apiKey: 'KEY', apiSecret });
  (adapter as unknown as { sleep: () => Promise<void> }).sleep = async () => undefined;
  return adapter;
}

const fill = (overrides: Record<string, string> = {}) => ({
  instId: 'BTC-EUR', side: 'buy', fillSz: '0.01', fillPx: '50000', fee: '-0.00001', feeCcy: 'BTC',
  ordId: 'o1', tradeId: 't1', billId: 'b1', fillTime: '1700000000000', ts: '1700000000001', ...overrides,
});

const simpleTrade = (overrides: Record<string, string> = {}) => ({
  billId: 'b9', instId: 'BTC-EUR', balChg: '0.004', px: '50000', fee: '0',
  tradeId: 's1', fillTime: '1700000050000', ts: '1700000050001', ...overrides,
});

const convert = (overrides: Record<string, string> = {}) => ({
  tradeId: 'c1', state: 'fullyFilled', baseCcy: 'BTC', quoteCcy: 'EUR', side: 'buy',
  fillPx: '60000', fillBaseSz: '0.002', fillQuoteSz: '120', ts: '1700000100000', ...overrides,
});

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  global.fetch = realFetch;
});

describe('OkxAdapter authentication', () => {
  it('is offered as a supported exchange', () => {
    expect(SUPPORTED_EXCHANGES.map((e) => e.name)).toContain('OKX');
  });

  it('signs the path and query, and keeps colons in the passphrase', async () => {
    mockHistory([]);
    await createAdapter().fetchSpotTrades();

    const { url, headers } = requests.find((r) => r.url.pathname.endsWith('/fills-history'))!;
    const expected = crypto
      .createHmac('sha256', SECRET)
      .update(`${headers['OK-ACCESS-TIMESTAMP']}GET${url.pathname}${url.search}`)
      .digest('base64');
    expect(headers['OK-ACCESS-SIGN']).toBe(expected);
    expect(headers['OK-ACCESS-KEY']).toBe('KEY');
    expect(headers['OK-ACCESS-PASSPHRASE']).toBe(PASSPHRASE);
  });

  it('finds the regional host and keeps using it', async () => {
    mockOkx((url) => (url.host === 'eea.okx.com' ? ok() : fail('50119', "API key doesn't exist")));
    await createAdapter().fetchSpotTrades();
    expect(requests.map((r) => r.url.host)).toEqual(['www.okx.com', ...Array(4).fill('eea.okx.com')]);
  });

  it('reports a key unknown to every region', async () => {
    mockOkx(() => fail('50119', "API key doesn't exist"));
    await expect(createAdapter().authenticate()).rejects.toThrow('not found on any OKX region');
    expect(requests).toHaveLength(3);
  });

  it('stops at the first host for other auth errors', async () => {
    mockOkx(() => fail('50105', 'Request header "OK-ACCESS-PASSPHRASE" incorrect.'));
    await expect(createAdapter().authenticate()).rejects.toMatchObject({ name: 'ExchangeAuthError' });
    expect(requests).toHaveLength(1);
  });

  it.each(['SECRETKEY', 'SECRETKEY:', ':phrase'])('rejects a secret without both parts (%s)', async (secret) => {
    mockOkx(() => ok());
    await expect(createAdapter(secret).authenticate()).rejects.toThrow('passphrase is missing');
    expect(requests).toHaveLength(0);
  });
});

describe('OkxAdapter trades', () => {
  it('records the net BTC of a buy and the fee in the quote currency', async () => {
    mockHistory([fill()]);
    const [trade] = await createAdapter().fetchSpotTrades();
    expect(trade).toMatchObject({
      type: 'BUY', btcAmount: 0.00999, pricePerBtc: 50000, totalAmount: 499.5,
      fees: 0.5, feesCurrency: 'EUR', quoteCurrency: 'EUR', timestamp: new Date(1700000000000),
    });
    expect(trade.totalAmount + trade.fees).toBeCloseTo(500, 8); // what was actually paid
  });

  it('keeps sells whole, with the fee in the quote currency', async () => {
    mockHistory([fill({ side: 'sell', fee: '-0.5', feeCcy: 'EUR' })]);
    const [trade] = await createAdapter().fetchSpotTrades();
    expect(trade).toMatchObject({ type: 'SELL', btcAmount: 0.01, totalAmount: 500, fees: 0.5, feesCurrency: 'EUR' });
  });

  it('treats a positive fee as a rebate', async () => {
    mockHistory([fill({ fee: '0.00001' })]);
    const [trade] = await createAdapter().fetchSpotTrades();
    expect(trade).toMatchObject({ btcAmount: 0.01001, fees: -0.5 });
  });

  it.each(['USDT', 'USDC'])('counts %s as USD', async (ccy) => {
    mockHistory([fill({ instId: `BTC-${ccy}` })]);
    const [trade] = await createAdapter().fetchSpotTrades();
    expect(trade).toMatchObject({ quoteCurrency: 'USD', feesCurrency: 'USD' });
  });

  it('ignores other coins', async () => {
    mockHistory([fill({ instId: 'ETH-EUR' }), fill({ instId: 'ETH-BTC' })], [convert({ baseCcy: 'ETH' })]);
    expect(await createAdapter().fetchSpotTrades()).toEqual([]);
  });

  it('merges equal fills of one order in the same millisecond, but not of different orders', async () => {
    mockHistory([
      fill({ tradeId: 't1' }),
      fill({ tradeId: 't2' }),
      fill({ tradeId: 't3', ordId: 'o2' }),
    ]);
    const trades = await createAdapter().fetchSpotTrades();
    expect(trades.map((t) => t.btcAmount)).toEqual([0.01998, 0.00999]);
    expect(trades[0]).toMatchObject({ totalAmount: 999, fees: 1 });
  });

  it('imports simple trades, which OKX leaves out of the fills', async () => {
    mockHistory([], [], [
      simpleTrade(),
      simpleTrade({ tradeId: 's2', balChg: '-0.002', instId: 'BTC-USDC', fillTime: '1700000060000' }),
      simpleTrade({ tradeId: 's3', instId: 'ETH-BTC' }),
    ]);
    const trades = await createAdapter().fetchSpotTrades();
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ type: 'BUY', btcAmount: 0.004, totalAmount: 200, fees: 0, quoteCurrency: 'EUR' });
    expect(trades[1]).toMatchObject({ type: 'SELL', btcAmount: 0.002, totalAmount: 100, quoteCurrency: 'USD' });

    const { url } = requests.find((r) => r.url.pathname.endsWith('/bills-archive'))!;
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ type: '30', ccy: 'BTC' });
  });

  it('stops on a simple trade with a fee instead of booking it wrong', async () => {
    mockHistory([], [], [simpleTrade({ fee: '-0.1' })]);
    await expect(createAdapter().fetchSpotTrades()).rejects.toThrow('Unexpected simple trade data');
  });

  it('imports successful BTC converts and sorts everything by time', async () => {
    mockHistory([fill({ fillTime: '1700000200000' })], [convert(), convert({ tradeId: 'c2', state: 'rejected' })]);
    const trades = await createAdapter().fetchSpotTrades();
    expect(trades.map((t) => t.exchangeTradeId)).toEqual(['c1', 't1']);
    expect(trades[0]).toMatchObject({ btcAmount: 0.002, pricePerBtc: 60000, totalAmount: 120, fees: 0 });
  });
});

describe('OkxAdapter paging and errors', () => {
  it('pages fills by bill ID', async () => {
    const all = Array.from({ length: 150 }, (_, i) =>
      fill({ tradeId: `t${i}`, ordId: `o${i}`, billId: String(1000 - i), fillTime: String(1700000000000 - i) }));
    mockOkx((url) => {
      if (!url.pathname.endsWith('/fills-history')) return ok();
      const after = Number(url.searchParams.get('after') || Infinity);
      return ok(all.filter((f) => Number(f.billId) < after).slice(0, 100));
    });
    expect(await createAdapter().fetchSpotTrades()).toHaveLength(150);
  });

  it('does not lose converts that share a timestamp across a page boundary', async () => {
    const all = Array.from({ length: 150 }, (_, i) =>
      convert({ tradeId: `c${i}`, ts: String(1700000000000 - Math.floor(i / 7)) }));
    mockOkx((url) => {
      if (!url.pathname.endsWith('/convert/history')) return ok();
      const after = Number(url.searchParams.get('after') || Infinity);
      return ok(all.filter((c) => Number(c.ts) < after).slice(0, 100));
    });
    expect(await createAdapter().fetchSpotTrades()).toHaveLength(150);
  });

  it('only returns trades since the last sync, with a small overlap', async () => {
    const since = 1700000000000;
    mockHistory([
      fill({ tradeId: 'new', fillTime: String(since + 1) }),
      fill({ tradeId: 'overlap', fillTime: String(since - 60_000) }),
      fill({ tradeId: 'old', fillTime: String(since - 3_600_000) }),
    ], [convert({ ts: String(since - 3_600_000) })]);
    const trades = await createAdapter().fetchSpotTrades(new Date(since));
    expect(trades.map((t) => t.exchangeTradeId)).toEqual(['overlap', 'new']);
    const { url } = requests.find((r) => r.url.pathname.endsWith('/fills-history'))!;
    expect(Number(url.searchParams.get('begin'))).toBeLessThan(since - 5 * 60_000);
  });

  it('retries rate limits with a fresh signature', async () => {
    let calls = 0;
    mockOkx(() => (++calls === 1 ? fail('50011', 'Too Many Requests', 429) : ok([{}])));
    await expect(createAdapter().authenticate()).resolves.toBe(true);
    expect(calls).toBe(2);
  });

  it('fails the sync instead of returning partial history', async () => {
    mockOkx((url) => (url.pathname.endsWith('/convert/history') ? { status: 502, body: '<html>' } : ok([])));
    await expect(createAdapter().fetchSpotTrades()).rejects.toThrow('HTTP 502');
  });

  it('never puts credentials in error messages', async () => {
    mockOkx(() => fail('50113', 'Invalid signature.'));
    const error: Error = await createAdapter().authenticate().then(() => { throw new Error('no error'); }, (e) => e);
    expect(error.message).toContain('Invalid signature');
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain(PASSPHRASE);
  });
});
