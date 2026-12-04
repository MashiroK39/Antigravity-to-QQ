// Plain console output works in Windows PowerShell 5.1 without extra packages.
export function downloadLength(response) {
  // fetch decompresses the body; an encoded Content-Length counts different bytes.
  const encoding = response.headers.get('content-encoding');
  if (encoding && encoding.toLowerCase().trim() !== 'identity') return undefined;
  const value = response.headers.get('content-length');
  if (!value || !/^\d+$/.test(value)) return undefined;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : undefined;
}

function size(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return `${bytes.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}
function duration(seconds) {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

export function createDownloadProgress({name, total, log = console.log, output = process.stdout, now = () => performance.now()}) {
  const interactive = output.isTTY === true && log === console.log;
  const started = now();
  let received = 0, lastUpdate = -Infinity, lastWidth = 0, frame = 0, closed = false;
  function render(state, force = false) {
    const time = now();
    // Avoid slowing a fast download or flooding redirected logs with chunk events.
    if (!force && time - lastUpdate < (interactive ? 200 : 2000)) return;
    lastUpdate = time;
    const columns = output.columns > 0 ? output.columns : 100;
    const width = columns >= 100 ? 22 : 10;
    const speed = received / Math.max((time - started) / 1000, 0.001);
    const ratio = total === undefined ? undefined : state === 'complete' ? 1 : total ? Math.min(received / total, 1) : 0;
    const percent = state === 'complete' ? 100 : Math.min((ratio ?? 0) * 100, 99.9);
    const filled = ratio === undefined ? (frame++ % width) : Math.floor(ratio * width);
    const bar = ratio === undefined
      ? '-'.repeat(filled) + '>' + '-'.repeat(width - filled - 1)
      : '#'.repeat(filled) + '-'.repeat(width - filled);
    const parts = [`[${bar}]${ratio === undefined ? '' : ` ${percent.toFixed(1)}%`}`,
      `${size(received)} / ${total === undefined ? 'unknown' : size(total)}`,
      received ? `${size(speed)}/s` : '--/s'];
    if (state === 'complete') parts.push('Done');
    else if (state === 'failed') parts.push('Failed');
    else if (state === 'verifying') parts.push('Verifying...');
    else if (total !== undefined && speed > 0) parts.push(`ETA ${duration(Math.ceil(Math.max(total - received, 0) / speed))}`);
    const line = parts.join(' | ');
    if (interactive) {
      const visible = line.slice(0, Math.max(1, columns - 1));
      output.write(`\r${visible.padEnd(Math.min(lastWidth, columns - 1))}${state === 'complete' || state === 'failed' ? '\n' : ''}`);
      lastWidth = visible.length;
    } else log(`${name}: ${line}`);
  }
  function finish(state) { if (!closed) { render(state, true); closed = true; } }
  render('downloading', true);
  return {
    update(bytes) { if (!closed) { received = bytes; render('downloading'); } },
    verifying() { if (!closed) render('verifying', true); },
    complete() { finish('complete'); },
    fail() { finish('failed'); },
  };
}
