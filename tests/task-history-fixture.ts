/** Existing dashboard fixtures already supply the selected tasks, independent of real dates. */
export function taskHistoryFixture(url: string, tasks: unknown[] = []) {
  const query = new URL(url, 'http://127.0.0.1').searchParams;
  const page = Number(query.get('page') || 1);
  return { date: query.get('date'), timeZone: 'Asia/Shanghai', page, pageSize: 50, total: tasks.length, totalPages: Math.max(1, Math.ceil(tasks.length / 50)), tasks: structuredClone(tasks.slice((page - 1) * 50, page * 50)) };
}
