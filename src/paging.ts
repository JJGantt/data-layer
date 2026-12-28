/**
 * Every row of a read that can pass the server's cap (at most 1000 rows whatever a query asks for, and nothing
 * marks the answer as cut). `page` runs the query over one range; it must be ordered, down to a unique
 * column, or rows move between pages. Read until an empty page, so a lower cap cuts nothing either.
 */
export async function allRows<T = any>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error?: { message: string } | null }>,
  size = 1000): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + size - 1);
    if (error) throw new Error(error.message);
    if (!data?.length) return rows;
    for (const r of data) rows.push(r);
  }
}
