/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { db } from '@/lib/db';
import {
  dedupePlayRecords,
  findDuplicatePlayRecordKeys,
  normalizePlayRecordYear,
} from '@/lib/play-record-dedupe';
import { PlayRecord } from '@/lib/types';

export const runtime = 'nodejs';

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
  };
}

function isLegacyPrivateLibraryPlayRecordKey(key: string): boolean {
  if (key.startsWith('private:progress:')) {
    return true;
  }

  const [source] = key.split('+');
  return Boolean(source?.startsWith('private-progress:'));
}

function isPublicPlayRecordKey(key: string): boolean {
  const [source, id] = key.split('+');
  return Boolean(source && id) && !isLegacyPrivateLibraryPlayRecordKey(key);
}

async function resolveAuthorizedUsername(
  request: NextRequest,
): Promise<{ username: string } | NextResponse> {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authResult.username ||
    authInfo?.username ||
    (authResult.isLocalMode ? '__local__' : '');

  if (!username) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!authResult.isLocalMode) {
    const config = await getConfig();
    if (username !== process.env.USERNAME) {
      const user = config.UserConfig.Users.find(
        (item) => item.username === username,
      );
      if (!user || user.banned) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }
  }

  return { username };
}

export async function GET(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const records = await db.getAllPlayRecords(auth.username);
    const legacyKeys = Object.keys(records).filter(
      (key) => !isPublicPlayRecordKey(key),
    );

    if (legacyKeys.length > 0) {
      await Promise.all(
        legacyKeys.map(async (key) => {
          await db.deletePlayRecordByKey(auth.username, key);
        }),
      );
    }

    const publicRecords = Object.fromEntries(
      Object.entries(records).filter(([key]) => isPublicPlayRecordKey(key)),
    );

    // 只在返回结果里按作品去重，不在读取时删除数据；
    // 旧片源记录只在保存同一作品的新记录（POST）时清理。
    const { deduped } = dedupePlayRecords(publicRecords);

    return NextResponse.json(deduped, {
      status: 200,
      headers: corsHeaders(),
    });
  } catch (error) {
    console.error('Failed to load play records', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

// 同账号的并发换源写入依次执行，避免两次去重互相删除。
const writes = new Map<string, Promise<void>>();
async function serializeHistoryWrite(user: string, write: () => Promise<void>) {
  const pending = (writes.get(user) ?? Promise.resolve()).then(write, write);
  writes.set(user, pending);
  try {
    await pending;
  } finally {
    if (writes.get(user) === pending) writes.delete(user);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const body = (await request.json()) as {
      key?: string;
      record?: PlayRecord;
    };
    const { key, record } = body;

    if (!key || !record) {
      return NextResponse.json(
        { error: 'Missing key or record' },
        { status: 400 },
      );
    }

    if (!record.title || !record.source_name || record.index < 1) {
      return NextResponse.json(
        { error: 'Invalid record data' },
        { status: 400 },
      );
    }

    const [source, id] = key.split('+');
    if (!source || !id) {
      return NextResponse.json(
        { error: 'Invalid key format' },
        { status: 400 },
      );
    }

    await serializeHistoryWrite(auth.username, async () => {
      const existingRecords = await db.getAllPlayRecords(auth.username);
      const duplicateKeys = findDuplicatePlayRecordKeys(
        existingRecords,
        key,
        record,
      );
      const timestamp = Number.isFinite(record.save_time)
        ? Math.min(record.save_time, Date.now())
        : Date.now();
      if (
        [key, ...duplicateKeys].some(
          (k) => existingRecords[k]?.save_time > timestamp,
        )
      )
        return;
      let nextYear = record.year;
      if (duplicateKeys.length > 0) {
        for (const dupKey of duplicateKeys) {
          const oldYear = existingRecords[dupKey]?.year;
          if (
            !normalizePlayRecordYear(nextYear) &&
            normalizePlayRecordYear(oldYear)
          ) {
            nextYear = oldYear;
          }
        }
      }

      await db.savePlayRecord(auth.username, source, id, {
        ...record,
        year: nextYear,
        save_time: timestamp,
      });

      // 新记录落库后再清理，失败时仍可由 GET 去重。
      await Promise.allSettled(
        duplicateKeys.map((dupKey) =>
          db.deletePlayRecordByKey(auth.username, dupKey),
        ),
      );
    });
    return NextResponse.json(
      { success: true },
      { status: 200, headers: corsHeaders() },
    );
  } catch (error) {
    console.error('Failed to save play record', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const { searchParams } = new URL(request.url);
    const key = searchParams.get('key');

    if (key) {
      if (key.startsWith('private:progress:')) {
        await db.deletePlayRecordByKey(auth.username, key);
      } else {
        const [source, id] = key.split('+');
        if (!source || !id) {
          return NextResponse.json(
            { error: 'Invalid key format' },
            { status: 400 },
          );
        }

        const allRecords = await db.getAllPlayRecords(auth.username);
        const targetRecord = allRecords[key];
        const siblingKeys = targetRecord
          ? findDuplicatePlayRecordKeys(allRecords, key, targetRecord)
          : [];

        await db.deletePlayRecord(auth.username, source, id);
        if (siblingKeys.length > 0) {
          await Promise.all(
            siblingKeys.map(async (dupKey) => {
              await db.deletePlayRecordByKey(auth.username, dupKey);
            }),
          );
        }
      }
    } else {
      const all = await db.getAllPlayRecords(auth.username);
      await Promise.all(
        Object.keys(all).map(async (rawKey) => {
          const [source, id] = rawKey.split('+');
          if (source && id) {
            await db.deletePlayRecord(auth.username, source, id);
            return;
          }

          await db.deletePlayRecordByKey(auth.username, rawKey);
        }),
      );
    }

    return NextResponse.json(
      { success: true },
      { status: 200, headers: corsHeaders() },
    );
  } catch (error) {
    console.error('Failed to delete play record', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...corsHeaders(),
      'Access-Control-Max-Age': '86400',
    },
  });
}
