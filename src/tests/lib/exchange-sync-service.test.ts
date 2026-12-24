/**
 * The next incremental sync starts from lastSyncAt, so it may only move when
 * nothing was missed. Otherwise the missed trades are silently skipped.
 */
jest.mock('@/lib/bitcoin-price-service', () => ({
  BitcoinPriceService: { calculateAndStorePortfolioSummary: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('@/lib/exchanges', () => ({
  ...jest.requireActual('@/lib/exchanges'),
  getExchangeAdapter: jest.fn(),
}));

import { testDb, setupTestDatabase, cleanTestDatabase, seedTestDatabase } from '../test-db';
import { createTestUserWithToken } from '../test-helpers';
import { EncryptionService } from '@/lib/encryption-service';
import { ExchangeSyncService } from '@/lib/exchange-sync-service';
import { getExchangeAdapter, NormalizedTransaction } from '@/lib/exchanges';

const LAST_SYNC = new Date('2026-01-01T00:00:00Z');

const trade = (day: number, overrides: Partial<NormalizedTransaction> = {}): NormalizedTransaction => ({
  type: 'BUY', btcAmount: 0.01, pricePerBtc: 50000, totalAmount: 500, currency: 'EUR',
  fees: 1, feesCurrency: 'EUR', transactionDate: new Date(Date.UTC(2026, 0, day)), notes: '', tags: '', ...overrides,
});
const unsaveable = (day: number) => trade(day, { btcAmount: NaN });

describe('ExchangeSyncService last sync date', () => {
  let connection: { id: number; userId: number };

  beforeAll(setupTestDatabase);
  beforeEach(async () => {
    await cleanTestDatabase();
    await seedTestDatabase();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const { user } = await createTestUserWithToken();
    connection = await testDb.exchangeConnection.create({
      data: {
        userId: user.id,
        exchangeName: 'KRAKEN',
        encryptedApiKey: EncryptionService.encrypt('KEY'),
        encryptedApiSecret: EncryptionService.encrypt('SECRET'),
        lastSyncAt: LAST_SYNC,
      },
    });
  });

  /** Sync with the exchange returning these trades, or failing with this error */
  async function sync(exchange: NormalizedTransaction[] | Error) {
    const fetchSpotTrades = jest.fn(async () => {
      if (exchange instanceof Error) throw exchange;
      return exchange;
    });
    (getExchangeAdapter as jest.Mock).mockReturnValue({ fetchSpotTrades, normalizeAll: (trades: unknown) => trades });

    const result = await ExchangeSyncService.syncExchange(connection.id, connection.userId);
    const saved = await testDb.exchangeConnection.findUniqueOrThrow({ where: { id: connection.id } });
    return { result, saved, fetchSpotTrades };
  }

  it('moves when every trade was saved', async () => {
    const { result, saved } = await sync([trade(2), trade(3)]);
    expect(result).toMatchObject({ success: true, imported: 2 });
    expect(saved.lastSyncStatus).toBe('success');
    expect(saved.lastSyncAt).toEqual(result.syncedAt);
  });

  it('stays when the exchange request fails', async () => {
    const { result, saved } = await sync(new Error('Exchange is down'));
    expect(result.success).toBe(false);
    expect(saved).toMatchObject({ lastSyncStatus: 'error', lastSyncAt: LAST_SYNC });
  });

  it('stays when no trade could be saved', async () => {
    const { result, saved } = await sync([unsaveable(2)]);
    expect(result.errors).toHaveLength(1);
    expect(saved).toMatchObject({ lastSyncStatus: 'error', lastSyncAt: LAST_SYNC });
  });

  it('stays when some trades could not be saved, and the next sync recovers them', async () => {
    const first = await sync([trade(2), unsaveable(3)]);
    expect(first.result).toMatchObject({ imported: 1 });
    expect(first.saved).toMatchObject({ lastSyncStatus: 'partial', lastSyncAt: LAST_SYNC });

    const second = await sync([trade(2), trade(3)]);
    expect(second.fetchSpotTrades).toHaveBeenCalledWith(LAST_SYNC);
    expect(second.result).toMatchObject({ imported: 1, skipped: 1, errors: [] });
    expect(second.saved.lastSyncAt).toEqual(second.result.syncedAt);
  });
});
