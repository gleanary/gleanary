import { onArticlesIngested } from '@/lib/enrichment';

/**
 * Runs one ingestion run (a feed poll, a newsletter poll, a Readwise import) and hands the ids
 * it inserted to the enrichment hook exactly once, on every exit path, as
 * docs/modules/article-enrichment.md §2.5 requires. The run pushes each new article id into
 * `newIds` as it goes, so an error after some inserts still enriches what landed.
 * @param run - The ingestion run; receives the list to push new article ids into
 * @returns What `run` returns
 */
export async function withIngestionRun<T>(run: (newIds: number[]) => Promise<T>): Promise<T> {
  const newIds: number[] = [];
  try {
    return await run(newIds);
  } finally {
    onArticlesIngested(newIds);
  }
}
