// Preload for tests/weekly-jobs.test.js. Stands in for the network: one feed
// item, and database answers taken from STUB_READ and STUB_WRITE (HTTP codes).
const item = `<rss><item><title>A headline</title><link>https://example.test/a</link><pubDate>${new Date().toUTCString()}</pubDate></item></rss>`;
const prompts = [
    { id: '1', prompt: 'First', is_active: true, created_at: '2026-01-01' },
    { id: '2', prompt: 'Second', is_active: false, created_at: '2026-01-02' }
];
globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method || 'GET';
    if (!url.includes('supabase.co')) return new Response(url.includes('openai.com') ? item : '<rss></rss>');
    console.log(`DB ${method}`);
    const status = Number(method === 'GET' ? process.env.STUB_READ : process.env.STUB_WRITE);
    if (method !== 'GET') return new Response(status === 204 || status === 201 ? null : 'refused', { status });
    return new Response(JSON.stringify(url.includes('postcard_prompts') ? prompts : []), { status });
};
