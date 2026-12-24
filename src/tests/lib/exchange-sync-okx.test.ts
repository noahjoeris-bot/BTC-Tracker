jest.mock('@/lib/bitcoin-price-service', () => ({
  BitcoinPriceService: { calculateAndStorePortfolioSummary: jest.fn().mockResolvedValue(undefined) },
}));

import { testDb, setupTestDatabase, cleanTestDatabase, seedTestDatabase } from '../test-db';
import { createTestUserWithToken } from '../test-helpers';
import { EncryptionService } from '@/lib/encryption-service';
import { ExchangeSyncService } from '@/lib/exchange-sync-service';
import { joinOkxSecret } from '@/lib/exchanges/okx-credentials';

const realFetch = global.fetch;
const reply = (body: unknown) => new Response(JSON.stringify(body));

describe('exchange sync with OKX', () => {
  beforeAll(setupTestDatabase);
  beforeEach(async () => {
    await cleanTestDatabase();
    await seedTestDatabase();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  async function connect() {
    const { user } = await createTestUserWithToken();
    const connection = await testDb.exchangeConnection.create({
      data: {
        userId: user.id,
        exchangeName: 'OKX',
        encryptedApiKey: EncryptionService.encrypt('KEY'),
        encryptedApiSecret: EncryptionService.encrypt(joinOkxSecret('SECRET', 'phrase')),
      },
    });
    return { userId: user.id, id: connection.id };
  }

  it('imports trades once', async () => {
    const { id, userId } = await connect();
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
  });
});
