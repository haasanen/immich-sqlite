import { Insertable, Kysely, sql } from 'kysely';
import { chunk } from 'lodash-es';
import { JOBS_LIBRARY_PAGINATION_SIZE } from 'src/constants.js';
import { AssetFileType, AssetOrder, AssetOrderBy, AssetType, AssetVisibility, ChecksumAlgorithm } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetTable } from 'src/schema/tables/asset.table.js';
import { BaseService } from 'src/services/base.service.js';
import { mediumFactory, newMediumService } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

// eslint-disable-next-line unicorn/no-unnecessary-parameters
const setup = (db?: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db || defaultDatabase,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(AssetRepository) };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

const newExternalLibrary = async (ctx: ReturnType<typeof setup>['ctx']) => {
  const { user } = await ctx.newUser();
  return ctx
    .get(LibraryRepository)
    .create({ ownerId: user.id, name: 'library', importPaths: [], exclusionPatterns: [] });
};

// Metadata extraction is repeatable: probing improves, files get repaired,
// and a re-run has to be able to correct what an earlier run stored.
const audioRow = (assetId: string, n: number) => ({
  assetId,
  bitrate: 100_000 + n,
  index: n,
  profile: n,
  codecName: `codec-${n}`,
});

const videoRow = (assetId: string, n: number) => ({
  assetId,
  bitrate: 200_000 + n,
  frameCount: 300 + n,
  timeBase: 600 + n,
  index: n,
  profile: n,
  level: n,
  colorPrimaries: n,
  colorTransfer: n,
  colorMatrix: n,
  dvProfile: n,
  dvLevel: n,
  dvBlSignalCompatibilityId: n,
  codecName: `vcodec-${n}`,
  formatName: `format-${n}`,
  formatLongName: `format long ${n}`,
  pixelFormat: `pixfmt-${n}`,
});

const keyframeRow = (assetId: string, n: number) => ({
  assetId,
  pts: [n],
  accDuration: [n],
  ownDuration: [n],
  totalDuration: 1000 + n,
  packetCount: 10 + n,
  outputFrames: 20 + n,
});

const withSortedLocked = <T extends { lockedProperties: readonly string[] | null }>(p: Promise<T>) =>
  p.then((r) => ({ ...r, lockedProperties: r.lockedProperties ? [...r.lockedProperties].sort() : r.lockedProperties }));

// Postgres returns the aggregate as text; SQLite returns a parsed object.
const parseAssetsJson = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);

describe(AssetRepository.name, () => {
  describe('deleteFile', () => {
    it('should delete only the requested asset and file type', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: other } = await ctx.newAsset({ ownerId: user.id });
      await sut.upsertFiles([
        { assetId: asset.id, type: AssetFileType.Sidecar, path: '/photos/photo.jpg.xmp' },
        { assetId: asset.id, type: AssetFileType.Thumbnail, path: '/photos/thumbnail.jpg' },
        { assetId: other.id, type: AssetFileType.Sidecar, path: '/photos/other.jpg.xmp' },
      ]);

      await sut.deleteFile({ assetId: asset.id, type: AssetFileType.Sidecar });

      await expect(
        ctx.database
          .selectFrom('asset_file')
          .where('assetId', 'in', [asset.id, other.id])
          .select('path')
          .orderBy('path')
          .execute(),
      ).resolves.toEqual([{ path: '/photos/other.jpg.xmp' }, { path: '/photos/thumbnail.jpg' }]);
    });
  });

  describe('getTimeBucket', () => {
    it('should order assets by local day first and fileCreatedAt within each day', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });

      const [{ asset: previousLocalDayAsset }, { asset: nextLocalDayEarlierAsset }, { asset: nextLocalDayLaterAsset }] =
        await Promise.all([
          ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('2026-03-09T00:30:00.000Z'),
            localDateTime: new Date('2026-03-08T22:30:00.000Z'),
          }),
          ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('2026-03-08T23:30:00.000Z'),
            localDateTime: new Date('2026-03-09T01:30:00.000Z'),
          }),
          ctx.newAsset({
            ownerId: user.id,
            fileCreatedAt: new Date('2026-03-08T23:45:00.000Z'),
            localDateTime: new Date('2026-03-09T01:45:00.000Z'),
          }),
        ]);

      await Promise.all([
        ctx.newExif({ assetId: previousLocalDayAsset.id, timeZone: 'UTC-2' }),
        ctx.newExif({ assetId: nextLocalDayEarlierAsset.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: nextLocalDayLaterAsset.id, timeZone: 'UTC+2' }),
      ]);

      const descendingBucket = await sut.getTimeBucket(
        '2026-03-01',
        { order: AssetOrder.Desc, userIds: [user.id], visibility: AssetVisibility.Timeline },
        auth,
      );
      expect(parseAssetsJson(descendingBucket.assets)).toEqual(
        expect.objectContaining({
          id: [nextLocalDayLaterAsset.id, nextLocalDayEarlierAsset.id, previousLocalDayAsset.id],
        }),
      );

      const ascendingBucket = await sut.getTimeBucket(
        '2026-03-01',
        { order: AssetOrder.Asc, userIds: [user.id], visibility: AssetVisibility.Timeline },
        auth,
      );
      expect(parseAssetsJson(ascendingBucket.assets)).toEqual(
        expect.objectContaining({
          id: [previousLocalDayAsset.id, nextLocalDayEarlierAsset.id, nextLocalDayLaterAsset.id],
        }),
      );
    });

    // live regression 2026-12-21: the browser month view sends withStacked=true,
    // which was the only path through this query that still emitted
    // `left join lateral` — SQLite rejects it at prepare ('near "select"'),
    // 500-ing every month-bucket request. The stack payload is positional:
    // [stackId, member count] for a stack primary, null for everything else.
    it('should attach stack info per asset when withStacked is set', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });

      const { asset: primary } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2026-03-10T10:00:00.000Z'),
        localDateTime: new Date('2026-03-10T10:00:00.000Z'),
      });
      const { asset: member } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2026-03-10T11:00:00.000Z'),
        localDateTime: new Date('2026-03-10T11:00:00.000Z'),
      });
      const { asset: standalone } = await ctx.newAsset({
        ownerId: user.id,
        fileCreatedAt: new Date('2026-03-10T12:00:00.000Z'),
        localDateTime: new Date('2026-03-10T12:00:00.000Z'),
      });
      const { stack } = await ctx.newStack({ ownerId: user.id }, [primary.id, member.id]);
      await Promise.all(
        [primary, member, standalone].map((asset) => ctx.newExif({ assetId: asset.id, timeZone: 'UTC' })),
      );

      const bucket = await sut.getTimeBucket(
        '2026-03-01',
        { order: AssetOrder.Desc, userIds: [user.id], visibility: AssetVisibility.Timeline, withStacked: true },
        auth,
      );
      const assets = parseAssetsJson(bucket.assets);

      // non-primary stack members drop out of the bucket itself
      expect(assets.id).toEqual([standalone.id, primary.id]);
      expect(assets.stack).toEqual([null, [stack.id, '2']]);
    });

    it('should order assets by originalFileName when fileCreatedAt is the same (takenAt)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });

      // create all the fake photos
      const [
        { asset: time1DSC0001Asset },
        { asset: time1DSC0002Asset },
        { asset: time2DSC0003Asset },
        { asset: time2DSC0004Asset },
      ] = await Promise.all([
        // both at 12:30AM
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T00:30:00.000Z'),
          localDateTime: new Date('2026-03-09T00:30:00.000Z'),
          originalFileName: 'DSC0001.jpg',
        }),
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T00:30:00.000Z'),
          localDateTime: new Date('2026-03-09T00:30:00.000Z'),
          originalFileName: 'DSC0002.jpg',
        }),
        // both at 1:45AM
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T01:45:00.000Z'),
          localDateTime: new Date('2026-03-09T01:45:00.000Z'),
          originalFileName: 'DSC0003.jpg',
        }),
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T01:45:00.000Z'),
          localDateTime: new Date('2026-03-09T01:45:00.000Z'),
          originalFileName: 'DSC0004.jpg',
        }),
      ]);

      // even though im not gonna do anything with these it's required!
      await Promise.all([
        ctx.newExif({ assetId: time1DSC0001Asset.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: time1DSC0002Asset.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: time2DSC0003Asset.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: time2DSC0004Asset.id, timeZone: 'UTC+2' }),
      ]);

      // check the values given by the bucket when descending
      const descendingBucket = await sut.getTimeBucket(
        '2026-03-01',
        {
          order: AssetOrder.Desc,
          userIds: [user.id],
          visibility: AssetVisibility.Timeline,
          orderBy: AssetOrderBy.TakenAt,
        },
        auth,
      );
      // make sure they're ordered correctly
      expect(parseAssetsJson(descendingBucket.assets)).toEqual(
        expect.objectContaining({
          id: [time2DSC0004Asset.id, time2DSC0003Asset.id, time1DSC0002Asset.id, time1DSC0001Asset.id],
        }),
      );

      // now do the same when ascending
      const ascendingBucket = await sut.getTimeBucket(
        '2026-03-01',
        {
          order: AssetOrder.Asc,
          userIds: [user.id],
          visibility: AssetVisibility.Timeline,
          orderBy: AssetOrderBy.TakenAt,
        },
        auth,
      );
      expect(parseAssetsJson(ascendingBucket.assets)).toEqual(
        expect.objectContaining({
          id: [time1DSC0001Asset.id, time1DSC0002Asset.id, time2DSC0003Asset.id, time2DSC0004Asset.id],
        }),
      );
    });

    it('should order assets by originalFileName when fileCreatedAt is the same (createdAt)', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const auth = factory.auth({ user: { id: user.id } });

      // create all the fake photos
      const [
        { asset: time1DSC0001Asset },
        { asset: time1DSC0002Asset },
        { asset: time2DSC0003Asset },
        { asset: time2DSC0004Asset },
      ] = await Promise.all([
        // createdAt = uploadedAt, fileCreatedAt = file metadata
        // both at 12:30AM
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T00:30:00.000Z'),
          localDateTime: new Date('2026-03-09T00:30:00.000Z'),
          createdAt: new Date('2026-03-09T00:30:00.000Z'),
          originalFileName: 'DSC0001.jpg',
        }),
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T00:30:00.000Z'),
          localDateTime: new Date('2026-03-09T00:30:00.000Z'),
          createdAt: new Date('2026-03-09T00:30:00.000Z'),
          originalFileName: 'DSC0002.jpg',
        }),
        // both at 1:45AM
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T01:45:00.000Z'),
          localDateTime: new Date('2026-03-09T01:45:00.000Z'),
          createdAt: new Date('2026-03-09T01:45:00.000Z'),
          originalFileName: 'DSC0003.jpg',
        }),
        ctx.newAsset({
          ownerId: user.id,
          fileCreatedAt: new Date('2026-03-09T01:45:00.000Z'),
          localDateTime: new Date('2026-03-09T01:45:00.000Z'),
          createdAt: new Date('2026-03-09T01:45:00.000Z'),
          originalFileName: 'DSC0004.jpg',
        }),
      ]);

      // even though im not gonna do anything with these it's required!
      await Promise.all([
        ctx.newExif({ assetId: time1DSC0001Asset.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: time1DSC0002Asset.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: time2DSC0003Asset.id, timeZone: 'UTC+2' }),
        ctx.newExif({ assetId: time2DSC0004Asset.id, timeZone: 'UTC+2' }),
      ]);

      // check the values given by the bucket when descending
      const descendingBucket = await sut.getTimeBucket(
        '2026-03-01',
        {
          order: AssetOrder.Desc,
          userIds: [user.id],
          visibility: AssetVisibility.Timeline,
          orderBy: AssetOrderBy.CreatedAt,
        },
        auth,
      );
      // make sure they're ordered correctly
      expect(parseAssetsJson(descendingBucket.assets)).toEqual(
        expect.objectContaining({
          id: [time2DSC0004Asset.id, time2DSC0003Asset.id, time1DSC0002Asset.id, time1DSC0001Asset.id],
        }),
      );

      // now do the same when ascending
      const ascendingBucket = await sut.getTimeBucket(
        '2026-03-01',
        {
          order: AssetOrder.Asc,
          userIds: [user.id],
          visibility: AssetVisibility.Timeline,
          orderBy: AssetOrderBy.CreatedAt,
        },
        auth,
      );
      expect(parseAssetsJson(ascendingBucket.assets)).toEqual(
        expect.objectContaining({
          id: [time1DSC0001Asset.id, time1DSC0002Asset.id, time2DSC0003Asset.id, time2DSC0004Asset.id],
        }),
      );
    });
  });

  describe('upsertExif', () => {
    it('should replace stored audio metadata on a second extraction', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        audio: audioRow(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        audio: audioRow(asset.id, 1),
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_audio').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(audioRow(asset.id, 1));
    });

    it('should replace stored video metadata on a second extraction', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        video: videoRow(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        video: videoRow(asset.id, 1),
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_video').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(videoRow(asset.id, 1));
    });

    it('should replace stored keyframe metadata on a second extraction', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        keyframes: keyframeRow(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        keyframes: keyframeRow(asset.id, 1),
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_keyframe').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(keyframeRow(asset.id, 1));
    });

    // A probe that could not read a stream sends no object at all, and that must
    // not be read as "delete what is already known".
    it('should leave stored media metadata alone when an extraction omits it', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'first' },
        audio: audioRow(asset.id, 2),
        lockedPropertiesBehavior: 'skip',
      });
      await sut.upsertExif({
        exif: { assetId: asset.id, description: 'second' },
        lockedPropertiesBehavior: 'skip',
      });

      await expect(
        ctx.database.selectFrom('asset_audio').selectAll().where('assetId', '=', asset.id).executeTakeFirstOrThrow(),
      ).resolves.toEqual(audioRow(asset.id, 2));
    });
    it('should append to locked columns', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal'],
      });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: ['dateTimeOriginal'] });

      await sut.upsertExif({
        exif: { assetId: asset.id, lockedProperties: ['description'] },
        lockedPropertiesBehavior: 'append',
      });

      await expect(
        withSortedLocked(
          ctx.database
            .selectFrom('asset_exif')
            .select('lockedProperties')
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ),
      ).resolves.toEqual({ lockedProperties: ['description', 'dateTimeOriginal'].sort() });
    });

    it('should deduplicate locked columns', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal', 'description'],
      });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: ['dateTimeOriginal', 'description'] });

      await sut.upsertExif({
        exif: { assetId: asset.id, lockedProperties: ['description'] },
        lockedPropertiesBehavior: 'append',
      });

      await expect(
        withSortedLocked(
          ctx.database
            .selectFrom('asset_exif')
            .select('lockedProperties')
            .where('assetId', '=', asset.id)
            .executeTakeFirstOrThrow(),
        ),
      ).resolves.toEqual({ lockedProperties: ['description', 'dateTimeOriginal'].sort() });
    });
  });

  describe('unlockProperties', () => {
    it('should unlock one property', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal', 'description'],
      });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: ['dateTimeOriginal', 'description'] });

      await sut.unlockProperties(asset.id, ['dateTimeOriginal']);

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: ['description'] });
    });

    it('should unlock all properties', async () => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newExif({
        assetId: asset.id,
        dateTimeOriginal: '2023-11-19T18:11:00',
        lockedProperties: ['dateTimeOriginal', 'description'],
      });

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: ['dateTimeOriginal', 'description'] });

      await sut.unlockProperties(asset.id, ['description', 'dateTimeOriginal']);

      await expect(
        ctx.database
          .selectFrom('asset_exif')
          .select('lockedProperties')
          .where('assetId', '=', asset.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ lockedProperties: null });
    });
  });

  describe('findLivePhotoMatch', () => {
    type LibraryKind = 'upload' | 'external' | 'other external';

    const setupLivePhoto = async ({ still, motion }: { still: LibraryKind; motion: LibraryKind }) => {
      const { ctx, sut } = setup();
      const { user } = await ctx.newUser();
      const newLibrary = () =>
        ctx
          .get(LibraryRepository)
          .create({ ownerId: user.id, name: 'library', importPaths: [], exclusionPatterns: [] });
      const [external, otherExternal] = await Promise.all([newLibrary(), newLibrary()]);
      const libraryIds = { upload: null, external: external.id, 'other external': otherExternal.id };
      const livePhotoCID = 'live-photo-cid';

      const [{ asset: stillAsset }, { asset: motionAsset }] = await Promise.all([
        ctx.newAsset({ ownerId: user.id, type: AssetType.Image, libraryId: libraryIds[still] }),
        ctx.newAsset({ ownerId: user.id, type: AssetType.Video, libraryId: libraryIds[motion] }),
      ]);
      await Promise.all([
        ctx.newExif({ assetId: stillAsset.id, livePhotoCID }),
        ctx.newExif({ assetId: motionAsset.id, livePhotoCID }),
      ]);

      const match = await sut.findLivePhotoMatch({
        ownerId: user.id,
        libraryId: libraryIds[still],
        livePhotoCID,
        otherAssetId: stillAsset.id,
        type: AssetType.Video,
      });

      return { match, motionAsset };
    };

    it.each<LibraryKind>(['upload', 'external'])(
      'should match a motion video in the same %s library',
      async (library) => {
        const { match, motionAsset } = await setupLivePhoto({ still: library, motion: library });

        expect(match).toEqual({ id: motionAsset.id, ownerId: motionAsset.ownerId });
      },
    );

    it.each<{ still: LibraryKind; motion: LibraryKind }>([
      { still: 'upload', motion: 'external' },
      { still: 'external', motion: 'upload' },
      { still: 'external', motion: 'other external' },
    ])('should not match a still in the $still library to a motion video in the $motion library', async (libraries) => {
      const { match } = await setupLivePhoto(libraries);

      expect(match).toBeUndefined();
    });
  });

  describe('createAll', () => {
    it('should return an empty array when given an empty input', async () => {
      const { sut } = setup();
      await expect(sut.createAll([])).resolves.toStrictEqual([]);
    });
  });

  describe('detectOfflineExternalAssets', () => {
    it('should offline the assets the matcher rejects and return how many it offlined', async () => {
      const { ctx, sut } = setup();
      const [library, otherLibrary] = await Promise.all([newExternalLibrary(ctx), newExternalLibrary(ctx)]);
      const deletedAt = new Date('2020-01-01T00:00:00.000Z');
      const newExternalAsset = (originalPath: string, dto: Partial<Insertable<AssetTable>> = {}) =>
        ctx.newAsset({ ownerId: library.ownerId, libraryId: library.id, isExternal: true, originalPath, ...dto });
      const [{ asset: kept }, { asset: rejected }, { asset: alreadyOffline }, { asset: otherLibraryAsset }] =
        await Promise.all([
          newExternalAsset('/keep/a.jpg'),
          newExternalAsset('/reject/b.jpg'),
          newExternalAsset('/reject/c.jpg', { isOffline: true, deletedAt }),
          ctx.newAsset({
            ownerId: otherLibrary.ownerId,
            libraryId: otherLibrary.id,
            isExternal: true,
            originalPath: '/reject/d.jpg',
          }),
        ]);

      await expect(sut.detectOfflineExternalAssets(library.id, (path) => path.startsWith('/keep/'))).resolves.toBe(1);

      await expect(sut.getById(kept.id)).resolves.toMatchObject({ isOffline: false, deletedAt: null });
      await expect(sut.getById(rejected.id)).resolves.toMatchObject({ isOffline: true, deletedAt: expect.any(Date) });
      await expect(sut.getById(alreadyOffline.id)).resolves.toMatchObject({ isOffline: true, deletedAt });
      await expect(sut.getById(otherLibraryAsset.id)).resolves.toMatchObject({ isOffline: false, deletedAt: null });
    });

    it('should offline each asset once when the same library is checked concurrently', async () => {
      const { ctx, sut } = setup();
      const library = await newExternalLibrary(ctx);
      const assets = Array.from({ length: JOBS_LIBRARY_PAGINATION_SIZE * 2 }, (_, index) =>
        mediumFactory.assetInsert({
          ownerId: library.ownerId,
          libraryId: library.id,
          isExternal: true,
          originalPath: `/reject/${index}.jpg`,
        }),
      );
      for (const batch of chunk(assets, 1000)) {
        await sut.createAll(batch);
      }

      const counts = await Promise.all([
        sut.detectOfflineExternalAssets(library.id, () => false),
        sut.detectOfflineExternalAssets(library.id, () => false),
      ]);

      expect(counts[0] + counts[1]).toBe(assets.length);
    }, 60_000);
  });
});

describe('getAssetIdByCity (Postgres distinct-on rewrite)', () => {
  it('returns exactly one asset id per city meeting the threshold', async () => {
    const { ctx, sut } = setup();
    const { user } = await ctx.newUser();
    const seedCity = async (city: string) => {
      for (let i = 0; i < 2; i++) {
        const { asset } = await ctx.newAsset({ ownerId: user.id });
        await ctx.newExif({ assetId: asset.id, city });
      }
    };
    await seedCity('Lima');
    await seedCity('Quito');
    const single = await ctx.newAsset({ ownerId: user.id });
    await ctx.newExif({ assetId: single.asset.id, city: 'Solo' });

    const res = await sut.getAssetIdByCity(user.id, { minAssetsPerField: 2, maxFields: 12 });
    expect(res.fieldName).toBe('exifInfo.city');
    expect(res.items.map((r) => r.value).sort()).toEqual(['Lima', 'Quito']);
    for (const item of res.items) {
      expect(typeof item.data).toBe('string');
    }
  });
});

describe('filterNewExternalAssetPaths (SQLite function-arg limit)', () => {
  it('accepts far more paths than the better-sqlite3 function-arg ceiling (fails at ~2000)', async () => {
    const { ctx, sut } = setup();
    const library = await newExternalLibrary(ctx);
    const paths = Array.from({ length: 2500 }, (_, i) => `/bulk/${i}.jpg`);
    const newPaths = await sut.filterNewExternalAssetPaths(library.id, paths);
    expect(newPaths.sort()).toEqual(paths.sort());
  });

  it('excludes paths that already exist as external assets of the library', async () => {
    const { ctx, sut } = setup();
    const library = await newExternalLibrary(ctx);
    await ctx.newAsset({
      ownerId: library.ownerId,
      libraryId: library.id,
      isExternal: true,
      originalPath: '/bulk/7.jpg',
    });
    const found = await sut.filterNewExternalAssetPaths(library.id, ['/bulk/7.jpg', '/bulk/999.jpg']);
    expect(found).toEqual(['/bulk/999.jpg']);
  });
});

describe('createAll (SQLite bind-variable limit)', () => {
  it('inserts a full 10k-row scan chunk with 12-column rows — the owner 2026-12-16 21:52 failure shape', async () => {
    const { ctx, sut } = setup();
    const library = await newExternalLibrary(ctx);
    const now = new Date('2017-07-28T17:13:32.120Z');
    const assets = Array.from({ length: 10_000 }, (_, i) => ({
      ownerId: library.ownerId,
      libraryId: library.id,
      checksum: Buffer.from(`checksum-${i}`),
      checksumAlgorithm: ChecksumAlgorithm.sha1Path,
      originalPath: `/pictures/bulk/${i}.jpg`,
      fileCreatedAt: now,
      fileModifiedAt: now,
      localDateTime: now,
      type: AssetType.Image,
      originalFileName: `${i}.jpg`,
      isExternal: true,
      livePhotoVideoId: null,
    }));
    const ids = await sut.createAll(assets);
    expect(ids).toHaveLength(10_000);
    expect(new Set(ids).size).toBe(10_000);
    // insertion order preserved across chunks: first/last ids map to first/last paths
    const ends: { id: string; originalPath: string }[] = await defaultDatabase
      .selectFrom('asset')
      .select(['id', 'originalPath'])
      .where('id', 'in', [ids[0], ids.at(-1)!])
      .execute();
    expect(ends.find((r) => r.id === ids[0])?.originalPath).toBe('/pictures/bulk/0.jpg');
    expect(ends.find((r) => r.id === ids.at(-1)!)?.originalPath).toBe('/pictures/bulk/9999.jpg');
    const stored = await defaultDatabase
      .selectFrom('asset')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('libraryId', '=', library.id)
      .execute();
    expect(stored[0].n).toBe(10_000);
  });
});
