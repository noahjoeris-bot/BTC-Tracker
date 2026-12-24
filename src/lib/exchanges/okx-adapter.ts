/**
 * OKX Exchange Adapter
 * Implements the OKX V5 API for fetching spot BTC trades, simple trades and converts.
 *
 * Authentication:
 *   - OK-ACCESS-KEY header: the API key
 *   - OK-ACCESS-SIGN header: base64 HMAC-SHA256 of (timestamp + method + requestPath + body), keyed with the secret
 *   - OK-ACCESS-TIMESTAMP header: ISO 8601 UTC timestamp with milliseconds
 *   - OK-ACCESS-PASSPHRASE header: the passphrase chosen when the key was created
 *
 * apiSecret holds both the secret key and the passphrase, see okx-credentials.ts.
 *
 * Accounts live on one regional host and keys are unknown on the others,
 * so the host is detected on first use.
 *
 * Endpoints used (all GET, Read permission):
 *   /api/v5/account/config         - credential check
 *   /api/v5/trade/fills-history    - spot fills, last 3 months only (OKX limit)
 *   /api/v5/account/bills-archive  - simple trades, which are missing from the fills; last 3 months only
 *   /api/v5/asset/convert/history  - converts
 */

import crypto from 'crypto';
import { BaseExchangeAdapter } from './base-exchange-adapter';
import { splitOkxSecret } from './okx-credentials';
import {
  ExchangeName,
  ExchangeTrade,
  ExchangeAuthError,
  ExchangeApiError,
  ExchangeRateLimitError,
} from './types';

const OKX_HOSTS = [
  'https://www.okx.com', // Global
  'https://eea.okx.com', // EU
  'https://us.okx.com',  // US and AU
];

const PAGE_LIMIT = 100; // OKX max per request
const SIMPLE_TRADE_BILL = '30';
const MAX_ATTEMPTS = 3;
const SINCE_OVERLAP_MS = 5 * 60 * 1000; // re-read a little; the sync service skips duplicates
const FILL_TIME_MARGIN_MS = 60 * 1000;  // OKX filters on ts, which can trail fillTime

const KEY_NOT_FOUND = '50119';
const KEY_NOT_FOUND_ERROR = 'OkxKeyNotFoundError';
const RATE_LIMIT_CODES = ['50011', '50013'];
const AUTH_ERROR_CODES = [
  '50100', '50101', '50102', '50103', '50104', '50105', '50106', '50107',
  '50110', '50111', '50112', '50113', '50114', KEY_NOT_FOUND, '50120', '50121',
];

// The app has no exchange rates for dollar stablecoins; count them as USD
// (same as the Binance CSV parser does for USDT)
const USD_STABLECOINS = ['USDT', 'USDC'];

/** Drop floating point noise without losing OKX's sub-satoshi fee precision */
function clean(value: number): number {
  return Number(value.toFixed(12));
}

function toCurrency(ccy: string): string {
  return USD_STABLECOINS.includes(ccy) ? 'USD' : ccy;
}

/** The fields we use from an OKX fill; numbers arrive as strings */
interface OkxFill {
  instId: string;
  side: string;
  fillSz: string;
  fillPx: string;
  fee: string; // negative = charged, positive = rebate
  feeCcy: string;
  ordId: string;
  tradeId: string;
  billId: string;
  fillTime: string;
  ts: string;
}

/** A balance change; a simple trade has one per currency */
interface OkxBill {
  billId: string;
  instId: string;
  balChg: string; // positive = received
  px: string;
  fee: string;
  tradeId: string;
  fillTime: string;
  ts: string;
}

interface OkxConvert {
  tradeId: string;
  state: string;
  baseCcy: string;
  quoteCcy: string;
  side: string;
  fillPx: string;
  fillBaseSz: string;
  fillQuoteSz: string;
  ts: string;
}

export class OkxAdapter extends BaseExchangeAdapter {
  readonly exchangeName: ExchangeName = 'OKX';
  readonly displayName = 'OKX';

  private host: string | null = null;

  /**
   * Make an authenticated GET request, detecting the account's host first.
   */
  private async signedRequest<T>(endpoint: string, params: Record<string, string> = {}): Promise<T[]> {
    if (!this.host) {
      this.host = await this.detectHost();
    }
    return this.requestFrom<T>(this.host, endpoint, params);
  }

  /**
   * Find the regional host that knows this API key. This also verifies the credentials.
   */
  private async detectHost(): Promise<string> {
    for (const host of OKX_HOSTS) {
      try {
        await this.requestFrom(host, '/api/v5/account/config');
        return host;
      } catch (error) {
        // Checked by name: instanceof is unreliable for Error subclasses compiled to ES5
        if (error instanceof Error && error.name === KEY_NOT_FOUND_ERROR) continue;
        throw error;
      }
    }
    throw new ExchangeAuthError('OKX', 'API key not found on any OKX region (global, EU, US/AU)');
  }

  private async requestFrom<T>(host: string, endpoint: string, params: Record<string, string> = {}): Promise<T[]> {
    const secret = splitOkxSecret(this.credentials.apiSecret);
    if (!secret) {
      throw new ExchangeAuthError('OKX', 'The API passphrase is missing');
    }
    const queryString = new URLSearchParams(params).toString();
    const requestPath = queryString ? `${endpoint}?${queryString}` : endpoint;

    for (let attempt = 1; ; attempt++) {
      // Sign every attempt: OKX rejects timestamps older than 30 seconds
      const timestamp = new Date().toISOString();
      const signature = crypto
        .createHmac('sha256', secret.secretKey)
        .update(`${timestamp}GET${requestPath}`)
        .digest('base64');

      let response: Response;
      try {
        response = await fetch(`${host}${requestPath}`, {
          method: 'GET',
          headers: {
            'OK-ACCESS-KEY': this.credentials.apiKey.trim(),
            'OK-ACCESS-SIGN': signature,
            'OK-ACCESS-TIMESTAMP': timestamp,
            'OK-ACCESS-PASSPHRASE': secret.passphrase,
          },
        });
      } catch (error) {
        if (attempt < MAX_ATTEMPTS) {
          await this.sleep(1000 * attempt);
          continue;
        }
        throw new ExchangeApiError('OKX', error instanceof Error ? error.message : 'Network error');
      }

      const body = await response.json().catch(() => null);
      const code = body?.code !== undefined ? String(body.code) : '';

      if (response.ok && code === '0') {
        return body.data || [];
      }

      const rateLimited = response.status === 429 || RATE_LIMIT_CODES.includes(code);
      if ((rateLimited || response.status >= 500) && attempt < MAX_ATTEMPTS) {
        await this.sleep(2000 * attempt);
        continue;
      }

      if (rateLimited) throw new ExchangeRateLimitError('OKX', 2000 * attempt);

      const message = code ? `${body.msg || 'Unknown error'} (code ${code})` : `HTTP ${response.status}`;
      if (AUTH_ERROR_CODES.includes(code)) {
        const error = new ExchangeAuthError('OKX', message);
        if (code === KEY_NOT_FOUND) error.name = KEY_NOT_FOUND_ERROR;
        throw error;
      }
      throw new ExchangeApiError('OKX', message, response.status);
    }
  }

  /**
   * Validate credentials against the account configuration endpoint.
   */
  async authenticate(): Promise<boolean> {
    this.host = await this.detectHost();
    return true;
  }

  /**
   * Fetch spot BTC fills, simple trades and converts.
   * Errors are thrown rather than skipped, so a sync never looks complete when it isn't.
   */
  async fetchSpotTrades(since?: Date): Promise<ExchangeTrade[]> {
    const cutoff = since ? since.getTime() - SINCE_OVERLAP_MS : 0;

    const fills = await this.fetchFills(cutoff);
    const simpleTrades = await this.fetchSimpleTrades(cutoff);
    const converts = await this.fetchConverts(cutoff);

    const trades = [
      ...this.parseFills(fills),
      ...this.parseSimpleTrades(simpleTrades),
      ...this.parseConverts(converts),
    ]
      .filter((trade) => trade.timestamp.getTime() >= cutoff)
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

    console.log(`[OKX] Fetched ${trades.length} BTC trades (${fills.length} spot fills, ${simpleTrades.length} simple trades, ${converts.length} converts read)`);
    return trades;
  }

  private fetchFills(cutoff: number): Promise<OkxFill[]> {
    // 10 requests per 2 seconds
    return this.fetchByBillId<OkxFill>('/api/v5/trade/fills-history', { instType: 'SPOT' }, cutoff, 250);
  }

  private fetchSimpleTrades(cutoff: number): Promise<OkxBill[]> {
    // 5 requests per 2 seconds
    return this.fetchByBillId<OkxBill>('/api/v5/account/bills-archive', { type: SIMPLE_TRADE_BILL, ccy: 'BTC' }, cutoff, 500);
  }

  private async fetchByBillId<T extends { billId: string }>(
    endpoint: string,
    filter: Record<string, string>,
    cutoff: number,
    pauseMs: number,
  ): Promise<T[]> {
    const rows: T[] = [];
    const params: Record<string, string> = { ...filter, limit: String(PAGE_LIMIT) };
    if (cutoff > 0) {
      params.begin = String(cutoff - FILL_TIME_MARGIN_MS);
    }

    for (;;) {
      const page = await this.signedRequest<T>(endpoint, params);
      rows.push(...page);
      if (page.length < PAGE_LIMIT) return rows;

      params.after = page[page.length - 1].billId;
      await this.sleep(pauseMs);
    }
  }

  private async fetchConverts(cutoff: number): Promise<OkxConvert[]> {
    const converts = new Map<string, OkxConvert>();
    const params: Record<string, string> = { limit: String(PAGE_LIMIT) };

    for (;;) {
      const page = await this.signedRequest<OkxConvert>('/api/v5/asset/convert/history', params);
      const known = converts.size;
      page.forEach((convert) => converts.set(convert.tradeId, convert));

      const oldest = Math.min(...page.map((convert) => Number(convert.ts)));
      if (page.length < PAGE_LIMIT || converts.size === known || oldest < cutoff) {
        return Array.from(converts.values());
      }

      // Pages are cut by time; include the oldest millisecond again so converts sharing it aren't lost
      params.after = String(oldest + 1);
      await this.sleep(250); // 6 requests per second
    }
  }

  /**
   * Parse BTC fills. An order can fill several times at one price in the same
   * millisecond; those are merged, because the sync service would take
   * equal-sized ones for duplicates.
   */
  private parseFills(fills: OkxFill[]): ExchangeTrade[] {
    const trades = new Map<string, ExchangeTrade>();

    for (const fill of fills) {
      const [base, quote] = fill.instId.split('-');
      if (base !== 'BTC') continue;

      const time = Number(fill.fillTime || fill.ts);
      const price = Number(fill.fillPx);
      const size = Number(fill.fillSz);
      const charged = -Number(fill.fee || 0);
      if (!(size > 0) || !(price > 0) || !(time > 0)) {
        throw new ExchangeApiError('OKX', `Unexpected fill data for trade ${fill.tradeId}`);
      }

      const isBuy = fill.side === 'buy';

      // OKX takes the fee out of what you receive: BTC on buys, quote currency on sells.
      // The app ignores BTC fees on trades, so record the BTC that really moved
      // and the fee's value in the quote currency.
      const feeInBtc = fill.feeCcy === 'BTC';
      const btcAmount = !feeInBtc ? size : isBuy ? size - charged : size + charged;
      const fees = feeInBtc ? charged * price : charged;
      const feesCurrency = toCurrency(feeInBtc ? quote : fill.feeCcy || quote);

      const key = [fill.ordId, fill.instId, fill.side, time, price, feesCurrency].join('|');
      const merged = trades.get(key);
      if (merged) {
        merged.btcAmount = clean(merged.btcAmount + btcAmount);
        merged.totalAmount = clean(merged.btcAmount * price);
        merged.fees = clean(merged.fees + fees);
        continue;
      }

      trades.set(key, {
        exchangeTradeId: fill.tradeId,
        type: isBuy ? 'BUY' : 'SELL',
        btcAmount: clean(btcAmount),
        pricePerBtc: price,
        totalAmount: clean(clean(btcAmount) * price),
        fees: clean(fees),
        feesCurrency,
        quoteCurrency: toCurrency(quote),
        timestamp: new Date(time),
      });
    }

    return Array.from(trades.values());
  }

  /**
   * Parse the BTC side of simple trades. The spread is part of the price.
   */
  private parseSimpleTrades(bills: OkxBill[]): ExchangeTrade[] {
    return bills
      .filter((bill) => bill.instId.split('-')[0] === 'BTC')
      .map((bill) => {
        const change = Number(bill.balChg);
        const price = Number(bill.px);
        const time = Number(bill.fillTime || bill.ts);
        // No fee has been seen here; stop rather than guess how one would be booked
        if (!change || !(price > 0) || !(time > 0) || Number(bill.fee || 0) !== 0) {
          throw new ExchangeApiError('OKX', `Unexpected simple trade data for bill ${bill.billId}`);
        }

        const btcAmount = clean(Math.abs(change));
        const quoteCurrency = toCurrency(bill.instId.split('-')[1]);
        return {
          exchangeTradeId: bill.tradeId,
          type: change > 0 ? 'BUY' as const : 'SELL' as const,
          btcAmount,
          pricePerBtc: price,
          totalAmount: clean(btcAmount * price),
          fees: 0,
          feesCurrency: quoteCurrency,
          quoteCurrency,
          timestamp: new Date(time),
        };
      });
  }

  /**
   * Parse BTC converts. The spread is part of the price; OKX charges no separate fee.
   */
  private parseConverts(converts: OkxConvert[]): ExchangeTrade[] {
    return converts
      .filter((convert) => convert.baseCcy === 'BTC' && convert.state === 'fullyFilled')
      .map((convert) => {
        const quoteCurrency = toCurrency(convert.quoteCcy);
        return {
          exchangeTradeId: convert.tradeId,
          type: convert.side === 'buy' ? 'BUY' as const : 'SELL' as const,
          btcAmount: Number(convert.fillBaseSz),
          pricePerBtc: Number(convert.fillPx),
          totalAmount: Number(convert.fillQuoteSz),
          fees: 0,
          feesCurrency: quoteCurrency,
          quoteCurrency,
          timestamp: new Date(Number(convert.ts)),
        };
      });
  }
}
