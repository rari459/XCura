import { XcuraShell } from "@/components/shell/XcuraShell";
import { loadConfig, toPublicConfig } from "@/lib/config";
import { getBundledSeedCurriculum } from "@/lib/db/bootstrap";
import {
  CURATED_PATHS,
  INITIAL_SAVED_BOOKMARK_IDS,
  M1_FIXTURE_ARTICLES,
} from "@/lib/fixtures/m1-articles";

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

export default function HomePage() {
  const publicConfig = toPublicConfig(loadConfig());
  const curriculum = getBundledSeedCurriculum();
  const initialDay = formatLocalDay(publicConfig.timezone);

  return (
    <XcuraShell
      initialArticles={M1_FIXTURE_ARTICLES}
      initialSavedIds={INITIAL_SAVED_BOOKMARK_IDS}
      curriculum={curriculum}
      curatedPaths={CURATED_PATHS}
      dailyFeedMax={publicConfig.daily_feed_max}
      initialDay={initialDay}
    />
  );
}
