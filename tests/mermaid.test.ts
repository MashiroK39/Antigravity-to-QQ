import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { renderMermaid, closeMermaidRenderer } from '../src/mermaid-renderer.js';
import { formatReply, packReply } from '../src/reply-math.js';

after(closeMermaidRenderer);

test('Mermaid flow and sequence diagrams become PNGs between their surrounding QQ text', async t => {
  const diagrams = [
    'flowchart LR\n  A[收到消息] --> B{群聊吗}\n  B -->|是| C[检查设置]\n  B -->|否| D[回复]',
    'sequenceDiagram\n  participant U as 用户\n  participant Q as 桥接\n  U->>Q: 提问\n  Q-->>U: 回复',
  ];
  for (const diagram of diagrams) {
    const source = ['~~~MeRmAiD',diagram,'~~~'].join('\n');
    const input = '说明\n'+source+'\n结束';
    const [message] = packReply(await formatReply(input));
    const [before,image,after] = message.segments;
    if (!image) {
      // Drawing is optional on installations without a supported browser.
      try { await renderMermaid(diagram,1,8*1024*1024); }
      catch (error) {
        if (error instanceof Error && error.message.includes('needs an installed')) {
          assert.equal(message.text,input);
          return t.skip(error.message);
        }
        throw error;
      }
    }
    assert.deepEqual(before,{text:'说明\n'});
    assert.deepEqual(after,{text:'\n结束'});
    assert.ok(image && 'png' in image);
    assert.equal(image.source,source);
    assert.equal(image.png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.ok(image.png.readUInt32BE(16)>140 && image.png.readUInt32BE(20)>100);
    assert.equal(message.text,input);
  }
});

test('invalid Mermaid is returned once verbatim and budget limits stop rendering', async () => {
  const input = '开始\n~~~mermaid\nnot a Mermaid diagram **原样**\n~~~\n结束';
  assert.deepEqual(await formatReply(input),[{text:input}]);
  for (const [pages,bytes] of [[0,1024],[1,0]]) {
    await assert.rejects(renderMermaid('graph LR; A-->B',pages,bytes),/limit/);
  }
  await assert.rejects(renderMermaid('x'.repeat(30_001),1,1024),/limit/);
});

test('multiple diagrams keep their QQ positions and a malformed diagram does not poison the next one', async () => {
  const first = '~~~mermaid\nflowchart LR\n A[输入] --> B[输出]\n~~~';
  const invalid = '~~~mermaid\nnot a diagram **原样**\n~~~';
  const last = '~~~mermaid\nsequenceDiagram\n A->>B: 继续\n~~~';
  const input = `之前\n${first}\n中间\n${invalid}\n之后\n${last}\n结束`;
  const segments = await formatReply(input);
  // A browser is optional on other installations; the first test verifies PNGs
  // when one is installed and reports a skip otherwise.
  if (!segments.some(segment => 'png' in segment)) {
    assert.deepEqual(segments, [{text:input}]);
    return;
  }
  assert.equal(segments.length, 5);
  assert.deepEqual(segments[0], {text:'之前\n'});
  assert.ok('png' in segments[1] && segments[1].source === first);
  assert.deepEqual(segments[2], {text:`\n中间\n${invalid}\n之后\n`});
  assert.ok('png' in segments[3] && segments[3].source === last);
  assert.deepEqual(segments[4], {text:'\n结束'});
  assert.equal(packReply(segments)[0].text, input);
});
