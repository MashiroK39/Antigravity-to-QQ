import assert from 'node:assert/strict';
import test from 'node:test';
import { shareCardText, normalizeShareCards } from '../src/share-cards.js';
import { Store } from '../src/store.js';
const news = { app: 'com.tencent.structmsg', meta: { news: { title: '文章 &amp; 笔记', desc: '一段简介', jumpUrl: 'https://www.zhihu.com/question/123?x=1&amp;y=2', preview: 'https://images.invalid/preview.png', tag: '知乎' } } };
const miniapp = { app: 'com.tencent.miniapp_01', meta: { detail_1: { title: '哔哩哔哩', desc: '视频标题', qqdocurl: 'https://b23.tv/example', url: 'pages/video?id=123', preview: 'https://images.invalid/a.png' } } };
test('QQ website, public-account and miniapp shares publish visible captions and the actual web destination', () => {
    const article = shareCardText(JSON.stringify(news));
    assert.match(article, /标题："文章 & 笔记"/);
    assert.match(article, /简介："一段简介"/);
    assert.ok(article.includes('https://www.zhihu.com/question/123?x=1&y=2'));
    assert.doesNotMatch(article, /preview|images\.invalid|structmsg/);
    assert.match(shareCardText(miniapp), /哔哩哔哩[\s\S]*视频标题[\s\S]*https:\/\/b23.tv\/example/);
    for (const url of ['https://github.com/example/repo', 'https://mp.weixin.qq.com/s/test', 'https://example.com/article']) {
        assert.ok(shareCardText({ meta: { news: { title: '标题', desc: '简介', jumpUrl: url } } }).includes(url));
    }
});
test('card parsing accepts standard alternate detail keys, clips captions and never uses thumbnails or app actions as a destination', () => {
    assert.ok(shareCardText({ title: 'Repo', url: 'https://github.com/example/repo' }).includes('Repo'));
    assert.ok(shareCardText({ meta: { article: { title: 'Title', description: 'Description', target_url: 'https://example.org' } } }).includes('Description'));
    const withPreview = shareCardText({meta:{preview:{url:'https://images.invalid/a.jpg'},article:{title:'Article',url:'https://example.org/article'}}});
    assert.ok(withPreview.includes('https://example.org/article'));
    assert.doesNotMatch(withPreview,/images\.invalid/);
    assert.ok(shareCardText({ meta: { news: { title: 'Title', jumpUrl: 'javascript:evil()', url: 'https://example.org' } } }).includes('https://example.org'));
    assert.ok(shareCardText({ meta: { news: { title: 'x'.repeat(5000), jumpUrl: 'https://example.org' } } }).length < 1000);
    for (const value of [null, [], 12, 'invalid JSON', 'x'.repeat(65537), { meta: { news: { title: 'Unknown', preview: 'https://images.invalid/a.jpg' } } },
        { meta: { detail_1: { title: 'Miniapp', url: 'pages/private', qqdocurl: 'weixin://run' } } },
        { url: 'https://user:secret@example.com' }, { url: 'file:///C:/secret' }, { url: 'javascript:alert(1)' }, { url: 'https://example.com/a\nb' }]) {
        assert.throws(() => shareCardText(value), /卡片/);
    }
});
test('normalization keeps text and image positions, preserves raw text JSON, and persists the full card during private debounce', () => {
    const segments = normalizeShareCards([
        { type: 'text', data: { text: '总结这篇' } },
        { type: 'json', data: { data: JSON.stringify(news) } },
        { type: 'image', data: { file: 'first.png' } },
        { type: 'text', data: { text: '也参考这张截图' } },
    ]);
    assert.deepEqual(segments.map(s => s.type), ['text', 'text', 'image', 'text']);
    assert.ok((segments[1].data.text as string).includes('www.zhihu.com'));
    const literal = { type: 'text', data: { text: JSON.stringify(news) } };
    assert.deepEqual(normalizeShareCards([literal]), [literal]);
    const db = new Store(':memory:');
    try {
        const text = segments.filter(s => s.type === 'text').map(s => s.data.text).join('');
        const task = db.enqueuePrivate({ selfId: '12345', kind: 'private', userId: '67890', messageId: 'share', text, segments, images: [{ file: 'first.png' }] }, 'message', 2000, 1000)!;
        const prompt = db.get(task.id)!.prompt;
        assert.ok(prompt.indexOf('总结这篇') < prompt.indexOf('[QQ 分享卡片]'));
        assert.ok(prompt.indexOf('www.zhihu.com') < prompt.indexOf('〔图片 1〕'));
        assert.ok(prompt.indexOf('〔图片 1〕') < prompt.indexOf('也参考这张截图'));
    }
    finally {
        db.close();
    }
});
