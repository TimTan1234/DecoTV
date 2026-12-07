/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { decodeBase58Config } from '@/lib/source-pool';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    // 🔐 使用统一认证函数
    const authResult = verifyApiAuth(request);

    // 认证失败
    if (!authResult.isValid && !authResult.isLocalMode) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 权限检查：仅站长可以拉取配置订阅（本地模式默认允许）
    if (!authResult.isLocalMode && !authResult.isOwner) {
      return NextResponse.json(
        { error: '权限不足，只有站长可以拉取配置订阅' },
        { status: 401 },
      );
    }

    const { url } = await request.json();

    if (!url) {
      return NextResponse.json({ error: '缺少URL参数' }, { status: 400 });
    }

    // 直接 fetch URL 获取配置内容
    const response = await fetch(url);

    if (!response.ok) {
      return NextResponse.json(
        { error: `请求失败: ${response.status} ${response.statusText}` },
        { status: response.status },
      );
    }

    const configContent = await response.text();

    // 对 configContent 进行 base58 解码
    let decodedContent;
    try {
      decodedContent = await decodeBase58Config(configContent);
    } catch (decodeError) {
      console.warn('Base58 解码失败', decodeError);
      throw decodeError;
    }

    return NextResponse.json({
      success: true,
      configContent: decodedContent,
      message: '配置拉取成功',
    });
  } catch (error) {
    console.error('拉取配置失败:', error);
    return NextResponse.json({ error: '拉取配置失败' }, { status: 500 });
  }
}
