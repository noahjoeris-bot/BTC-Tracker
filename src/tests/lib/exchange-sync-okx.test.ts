/**
 * A failed sync must not move lastSyncAt: the next incremental sync starts
 * from it and would silently skip the trades the failed one missed.
 */
jest.mock('@/lib/bitcoin-price-service', () => ({
  BitcoinPriceService: { calculateAndStorePortfolioSummary: jest.fn().mockResolvedValue(undefined) },
}));

import { testDb, setupTestDatabase, cleanTestDatabase, seedTestDatabase } from '../test-db';
import { createTestUserWithToken } from '../test-helpers';
import { EncryptionService } from '@/lib/encryption-service';
import { ExchangeSyncService } from '@/lib/exchange-sync-service';
import { joinOkxSecret } from '@/lib/exchanges/okx-credentials';

const realFetch = global.fetch;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('exchange sync with OKX', () => {
  beforeAll(setupTestDatabase);
  beforeEach(async () => {
    await cleanTestDatabase();
    await seedTestDatabase();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  async function connect(lastSyncAt: Date | null) {
    const { user } = await createTestUserWithToken();
    const connection = await testDb.exchangeConnection.create({
      data: {
        userId: user.id,
        exchangeName: 'OKX',
        encryptedApiKey: EncryptionService.encrypt('KEY'),
        encryptedApiSecret: EncryptionService.encrypt(joinOkxSecret('SECRET', 'phrase')),
        lastSyncAt,
      },
    });
    return { userId: user.id, id: connection.id };
  }

  it('keeps the last sync date when a sync fails', async () => {
    const lastSyncAt = new Date('2026-12-01T00:00:00Z');
    const { id, userId } = await connect(lastSyncAt);
    global.fetch = (async () => reply({ code: '50105', msg: 'Passphrase incorrect' }, 401)) as typeof fetch;

    const result = await ExchangeSyncService.syncExchange(id, userId);

    expect(result.success).toBe(false);
    const saved = await testDb.exchangeConnection.findUniqueOrThrow({ where: { id } });
    expect(saved.lastSyncStatus).toBe('error');
    expect(saved.lastSyncAt).toEqual(lastSyncAt);
  });

  it('imports trades once and moves the last sync date', async () => {
    const { id, userId } = await connect(null);
    global.fetch = (async (input: string) => reply({
      code: '0',
      msg: '',
      data: input.includes('fills-history')
        ? [{
            instId: 'BTC-USDT', side: 'buy', fillSz: '0.01', fillPx: '50000', fee: '-0.00001', feeCcy: 'BTC',
            ordId: 'o1', tradeId: 't1', billId: 'b1', fillTime: '1790000000000', ts: '1790000000001',
          }]
        : [],
    })) as unknown as typeof fetch;

    expect(await ExchangeSyncService.syncExchange(id, userId)).toMatchObject({ success: true, imported: 1, skipped: 0 });
    expect(await ExchangeSyncService.syncExchange(id, userId, true)).toMatchObject({ success: true, imported: 0, skipped: 1 });

    const [transaction] = await testDb.bitcoinTransaction.findMany({ where: { userId } });
    expect(transaction).toMatchObject({ type: 'BUY', btcAmount: 0.00999, originalCurrency: 'USD', fees: 0.5, feesCurrency: 'USD' });
    const saved = await testDb.exchangeConnection.findUniqueOrThrow({ where: { id } });
    expect(saved.lastSyncAt).not.toBeNull();
  });
});
