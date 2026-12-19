import { NextResponse } from "next/server";

import { loadConfig, toPublicConfig } from "@/lib/config";
import { getActiveM1FeedArticles } from "@/lib/fixtures/m1-articles";
import type { FeedResponse } from "@/lib/ui/types";

function formatLocalDay(timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export async function GET() {
  const publicConfig = toPublicConfig(loadConfig());
  const active = getActiveM1FeedArticles();
  const day = formatLocalDay(publicConfig.timezone);

  const response: FeedResponse = {
    day,
    timezone: publicConfig.timezone,
    items: active.map((article, idx) => ({
      position: idx + 1,
      article,
    })),
    nextCursor: null,
    remaining: Math.max(0, publicConfig.daily_feed_max - active.length),
    shortage:
      active.length < publicConfig.daily_feed_max
        ? `Static M1 fixture inventory contains ${active.length} reviewed articles (daily cap ${publicConfig.daily_feed_max}).`
        : null,
  };

  return NextResponse.json(response, {
    status: 200,
    headers: {
      "cache-control": "public, max-age=0, must-revalidate",
    },
  });
}
