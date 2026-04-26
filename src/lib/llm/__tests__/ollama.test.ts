import { OllamaCaller } from '../ollama';

describe('OllamaCaller', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  test('정상 응답: message.content 추출', async () => {
    global.fetch = jest.fn(async () => new Response(
      JSON.stringify({ model: 'qwen2.5', message: { role: 'assistant', content: '{"echo":"pong"}' }, done: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;

    const c = new OllamaCaller('http://host:11434', 'qwen2.5:14b');
    const out = await c.call('test');
    expect(out).toBe('{"echo":"pong"}');
  });

  test('HTTP 5xx → throw', async () => {
    global.fetch = jest.fn(async () => new Response('boom', { status: 503 })) as unknown as typeof fetch;
    const c = new OllamaCaller('http://host:11434', 'm');
    await expect(c.call('x')).rejects.toThrow(/HTTP 503/);
  });

  test('content 누락 → throw', async () => {
    global.fetch = jest.fn(async () => new Response(
      JSON.stringify({ done: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch;
    const c = new OllamaCaller('http://host:11434', 'm');
    await expect(c.call('x')).rejects.toThrow(/missing message.content/);
  });

  test('타임아웃 → AbortError → throw timeout 메시지', async () => {
    global.fetch = jest.fn((_url: string, init?: RequestInit) => {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as unknown as typeof fetch;
    const c = new OllamaCaller('http://host:11434', 'm');
    await expect(c.call('x', { timeoutMs: 50 })).rejects.toThrow(/timeout/);
  });

  test('baseUrl 후행 슬래시 정규화', async () => {
    const fetchMock = jest.fn(async () => new Response(
      JSON.stringify({ message: { content: 'ok' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as jest.Mock;
    global.fetch = fetchMock as unknown as typeof fetch;

    const c = new OllamaCaller('http://host:11434/', 'm');
    await c.call('x');
    expect(fetchMock).toHaveBeenCalledWith('http://host:11434/api/chat', expect.any(Object));
  });

  test('format=json 옵션 전송', async () => {
    const fetchMock = jest.fn(async () => new Response(
      JSON.stringify({ message: { content: 'ok' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as jest.Mock;
    global.fetch = fetchMock as unknown as typeof fetch;

    const c = new OllamaCaller('http://host:11434', 'm');
    await c.call('x', { responseFormat: 'json' });
    const body = JSON.parse(((fetchMock.mock.calls[0][1] as RequestInit).body as string));
    expect(body.format).toBe('json');
    expect(body.stream).toBe(false);
    expect(body.messages[0]).toEqual({ role: 'user', content: 'x' });
  });
});
