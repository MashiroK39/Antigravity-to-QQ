import assert from 'node:assert/strict';
import test from 'node:test';
import { formatReply, formulaSpans, packFormattedReply, packReply, replySpans } from '../src/reply-math.js';
import { splitReplyText } from '../src/reply-split.js';
import { structuredReplySource, type ConversationReplies } from '../src/desktop-replies.js';

test('all decimal places, steps and prose survive the reported calculation', async () => {
  const source = String.raw`按图中左侧算式计算：
$$\frac{(6.1360 - 6.1060) \times 100000}{6.1360} = \frac{0.03 \times 100000}{6.1360} = \frac{3000}{6.1360} \approx 488.92$$
（精确结果约为 488.9179）`;
  assert.deepEqual(await formatReply(source), [{text:
    '按图中左侧算式计算：\n(6.1360 − 6.1060) × 100000 ÷ 6.1360 = 0.03 × 100000 ÷ 6.1360 = 3000 ÷ 6.1360 ≈ 488.92\n（精确结果约为 488.9179）'}]);
  assert.deepEqual(await formatReply(String.raw`$\frac{a+b}{c+d}$；$x/\dfrac{a}{b}$；$x^2$`),
    [{text:'(a + b) ÷ (c + d)；x / (a ÷ b)；x²'}]);
});

test('matrices, cases with inequalities and aligned derivations are ordered real PNGs', async () => {
  const matrix = String.raw`\[\begin{pmatrix}1&2\\3&4\end{pmatrix}\]`;
  const cases = String.raw`$$\begin{cases}x^2&x\geq 0\\-x&x<0\end{cases}$$`;
  const lines = String.raw`\begin{aligned}a&=b+c\\&=d\end{aligned}`;
  for (const formula of [matrix, cases, lines]) {
    const [message] = packReply(await formatReply('开始\n'+formula+'\n结束'));
    const [before, image, after] = message.segments;
    assert.deepEqual(before,{text:'开始\n'});
    assert.deepEqual(after,{text:'\n结束'});
    assert.ok('png' in image);
    assert.equal(image.source,formula);
    assert.equal(image.png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.ok(image.png.readUInt32BE(16)>80 && image.png.readUInt32BE(20)>80);
    assert.equal(message.text,'开始\n'+formula+'\n结束');
  }
});

test('dollar prices, inline code and invalid TeX retain their source while fenced TeX travels as code', async () => {
  const code = ['Prices $5 and $10.', '`$x^2$`', '```tex', '$x^2$', '```', '~~~latex', '$a$', '~~~',
    String.raw`escaped \$5 and \\(not math\\)`, String.raw`bad $\unknowncommand{x}$`].join('\n');
  const input = code + '\nthen \\(x_2\\).';
  assert.equal(formulaSpans(input).length,2);
  const segments = await formatReply(input);
  assert.equal(segments.filter(s => 'png' in s).length, 2);
  assert.deepEqual(segments.filter(s => 'png' in s).map(s=>s.source), ['```tex\n$x^2$\n```','~~~latex\n$a$\n~~~']);
  assert.equal(packReply(segments)[0].text, code.replace('`$x^2$`','$x^2$')
    .replace(String.raw`escaped \$5 and \\(not math\\)`,String.raw`escaped $5 and \(not math\)`) + '\nthen x₂.');
});

test('nested fences protect literal backticks, XML and math; a long code block is paged once in place', async () => {
  const lines = Array.from({length:61}, (_,i) => i === 1 ? '    # 中文 <&> ` $x$' : '    x += 1');
  const src = ['````python',...lines,'````'].join('\r\n');
  const input = '示例 `x`\n' + src + '\n结果 $x^2$';
  const parts = await formatReply(input);
  assert.deepEqual(parts[0],{text:'示例 x\n'});
  assert.deepEqual(parts.at(-1),{text:'\n结果 x²'});
  const images = parts.filter(s => 'png' in s);
  assert.equal(images.length,2);
  for (const image of images) {
    assert.equal(image.png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.ok(image.png.readUInt32BE(16) <= 1450);
    assert.ok(image.png.readUInt32BE(20) <= 2604);
  }
  assert.equal(packReply(parts)[0].text,'示例 x\n'+src+'\n结果 x²');
});

test('bubble-sort reply delivers its code image, then readable complexity bullets', async () => {
  const source = ['### 冒泡排序','```python','def f(x): return x ** 2','```','',
    '- **平均 / 最坏时间复杂度**：$O(n^2)$','- **最好时间复杂度**：$O(n)$（已有序）',
    '- **空间复杂度**：$O(1)$'].join('\n');
  const [title,image,list] = await formatReply(source);
  assert.deepEqual(title,{text:'冒泡排序\n'});
  assert.ok('png' in image && image.source.includes('return x ** 2'));
  assert.deepEqual(list,{text:'\n• 平均 / 最坏时间复杂度：O(n²)\n• 最好时间复杂度：O(n)（已有序）\n• 空间复杂度：O(1)'});
});

test('indented native display lists stay text while actual Markdown indentation and fenced code remain code',async()=>{
  const display='1. 例句\n\n    • First example\n\n    • Second example\n\n2. 下一项';
  assert.equal(replySpans(display,true).filter(span=>'code' in span).length,0);
  assert.ok((await formatReply(display,true)).every(part=>'text' in part));
  assert.equal(replySpans('    def f():\n        return 1').filter(span=>'code' in span).length,1);
  const fenced='```python\ndef f():\n\n\n    return 1\n```',parts=await formatReply(fenced,true);
  assert.equal(parts.length,1);assert.ok('png' in parts[0]);assert.equal(parts[0].source,fenced);
});

test('excess paragraph gaps and text/image boundary gaps shrink without changing code blank lines or inline spacing',async()=>{
  assert.deepEqual(await formatReply('开头\n\n\n\n第二段'),[{text:'开头\n\n第二段'}]);
  assert.deepEqual(await formatReply('开头\n\n  \n\n第二段',true),[{text:'开头\n\n第二段'}]);
  const code='```python\ndef f():\n\n\n    return 1\n```';
  for(const desktop of [false,true]){
    const parts=await formatReply('开头\n\n\n'+code+'\n\n\n结束',desktop);
    assert.deepEqual(parts[0],{text:'开头\n'});assert.deepEqual(parts.at(-1),{text:'\n结束'});assert.ok('png' in parts[1]);assert.equal(parts[1].source,code);
  }
});

test('formatting around media, escaped punctuation and literal code stay distinguishable', async () => {
  const formula = String.raw`$\begin{pmatrix}1&2\\3&4\end{pmatrix}$`;
  const input = '***矩阵 '+formula+' 结束***，`x ** 2`，\\*\\*字面量\\*\\*，2 * 3，snake_case，未闭合 **';
  const [before,image,after] = await formatReply(input);
  assert.deepEqual(before,{text:'矩阵 '});
  assert.ok('png' in image && image.source === formula);
  assert.deepEqual(after,{text:' 结束，x ** 2，**字面量**，2 * 3，snake_case，未闭合 **'});
  assert.deepEqual(await formatReply('**字面量** 和 ` $x$ `',true),[{text:'**字面量** 和 $x$'}]);
});

test('QQ text keeps nested list order and link targets, including dollars in URLs', async () => {
  const url = 'https://example.org/a_b/$x$';
  const input = ['3. **第一项**','4. _第二项_','   - [文档][ref]','','> 引用 `a_b`','',
    '[ref]: '+url].join('\n');
  assert.deepEqual(await formatReply(input),[{text:'3. 第一项\n4. 第二项\n  • 文档（'+url+'）\n\n│ 引用 a_b'}]);
  assert.deepEqual(await formatReply('[**复杂度 $n^2$**]('+url+')'),[{text:'复杂度 n²（'+url+'）'}]);
  assert.deepEqual(await formatReply(url),[{text:url}]);
});

test('very long lines wrap, unknown languages render, oversized blocks fall back without losing later text', async () => {
  const block = '~~~unknown\n\t' + '宽'.repeat(90) + '\n~~~';
  const [part] = await formatReply(block);
  assert.ok('png' in part);
  assert.ok(part.png.readUInt32BE(16) <= 1450 && part.png.readUInt32BE(20) >= 84+3*42);
  const large = '```text\n' + 'a'.repeat(40001) + '\n```';
  assert.deepEqual(await formatReply(large+'\n值 $x_2$'), [{text:large+'\n值 x₂'}]);
});

test('a code-only desktop turn prefers matching Markdown and rejects changed indentation', () => {
  const dom = 'DOM\n```\ndef f():\n    pass\n```';
  const source = '示例\n~~~python\ndef f():\n    pass\n~~~';
  const run = {turn:1,prompt:'code',ended:false,replies:[{id:'r',done:true,text:source}]};
  assert.equal(structuredReplySource(run,1,'code',1,dom),source);
  assert.equal(structuredReplySource(run,1,'code',1,dom.replace('    pass','pass')),dom.replace('    pass','pass'));
});

test('pagination preserves Unicode, formula order and receipt text', () => {
  const png = Buffer.from('fake');
  const parts=packReply([{text:'🟦abcd'}, {png,source:'$M$'}, {text:'ef'}],3);
  assert.deepEqual(parts.map(p=>p.text),['(1/3)\n🟦ab','(2/3)\ncd$M$e','(3/3)\nf']);
  assert.deepEqual(parts[1].segments,[{text:'(2/3)\ncd'},{png,source:'$M$'},{text:'e'}]);
});

test('Markdown and HTML follow-up checklists retain order, nesting and state', async () => {
  const markdown = '3. [X] 编译\n   - [ ] 部署\n4. [ ] 发布';
  const html = '<ol start="3"><li><input type="checkbox" checked> 编译<ul><li><input type="checkbox">部署</li></ul></li>'+
    '<li><input type=checkbox> 发布</li></ol>';
  const expected = '3. ☑ 编译\n  ☐ 部署\n4. ☐ 发布';
  for (const body of [markdown,html]) {
    const source='结果\n\n<details><summary><b>核对进度</b></summary>\n\n'+body+'\n\n</details>\n\n结束';
    assert.deepEqual((await packFormattedReply(source)).map(m=>m.text),['结果\n\n【核对进度】\n\n'+expected+'\n\n结束']);
  }
  assert.deepEqual(await formatReply('- <input type=checkbox checked> 已办\n- <input type=checkbox> 待办'),[{text:'☑ 已办\n☐ 待办'}]);
});

test('expanded disclosures preserve nested rich content, code examples and the original order', async () => {
  const example='<details><summary>这是代码</summary><input type=checkbox></details>';
  const raw='    leading code\n\n<details><summary>计算</summary>\n\n值 $x^2$\n\n'+
    '~~~html\n'+example+'\n~~~\n\n<details><summary>数据</summary>\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n</details>\n</details>\n\n尾声';
  const parts=await formatReply(raw);
  assert.deepEqual(parts.filter(p=>'png' in p).map(p=>p.source),['    leading code','~~~html\n'+example+'\n~~~','| A | B |\n|---|---|\n| 1 | 2 |']);
  const text=parts.map(p=>'text' in p?p.text:'(图)').join('');
  assert.match(text,/^\(图\)\s+【计算】\s+值 x²\s+\(图\)\s+【数据】\s+\(图\)\s+尾声$/);
  assert.deepEqual(await formatReply('示例：`'+example+'`'),[{text:'示例：'+example}]);
  const hidden='<details open><summary>结果</summary><p>公开</p><div data-tool-result>私有输出</div></details>';
  assert.deepEqual(await formatReply(hidden),[{text:'【结果】\n\n公开'}]);
});

test('disclosures and checklist states inside table cells stay in the table image', async () => {
  const pipe='| 进度 | 数量 |\n| --- | --- |\n| <details><summary>任务</summary><input type=checkbox checked> 编译</details> | 1 |';
  const html='<table><tr><th>进度</th><th>数量</th></tr><tr><td><details><summary>任务</summary>'+
    '<input type=checkbox checked>编译</details></td><td>1</td></tr></table>';
  const [pipeImage]=await formatReply(pipe);
  assert.ok('png' in pipeImage);
  const [p]=replySpans(pipeImage.source), [h]=replySpans(html);
  assert.ok('table' in p && 'table' in h);
  for (const span of [p,h]) {
    assert.equal(span.table.rows.length,2);
    assert.deepEqual(span.table.rows[1],[['【任务】\n☑ 编译'],['1']]);
  }
});

test('long QQ replies move complete URLs, standalone commands and inline commands across message boundaries', async () => {
  const url = 'https://example.invalid/file_(v2)?a=1&b=2#here';
  const prefix = '甲'.repeat(1392);
  const cmd = 'tool-name build --input "two words"';
  for (const source of [prefix+'\n下载 '+url, prefix+'。下载（'+url+'）。',
    prefix+'\n'+cmd+'\n下一步', prefix+'中间 `'+cmd+'` 然后继续',prefix+'执行 '+cmd+'。']) {
    const parts = (await packFormattedReply(source)).map(p=>p.text.replace(/^\(\d+\/\d+\)\n/,''));
    assert.equal(parts.join(''),source.replaceAll('`',''));
    assert.ok(parts.some(p=>p.includes(source.includes(url)?url:cmd)));
    assert.ok(parts.every(p=>Array.from(p).length<=1400));
  }
  assert.deepEqual(splitReplyText('甲乙。丙丁戊己',5),['甲乙。','丙丁戊己']);
  assert.deepEqual(splitReplyText('第一段\n\n第二段\n第三段',10),['第一段\n\n','第二段\n第三段']);
  assert.deepEqual(splitReplyText('甲👩‍🔬乙',3),['甲','👩‍🔬','乙']);
  const huge = 'https://test.invalid/'+'x'.repeat(3000);
  const split = splitReplyText(huge);
  assert.equal(split.join(''),huge);
  assert.ok(split.every(p=>p.length>0 && p.length<=1400));
  const png = Buffer.from('test');
  const media = packReply([{text:prefix},{png,source:'pic'},{text:url}]);
  assert.equal(media.length,2);
  assert.ok('png' in media[0].segments[1]);
  assert.equal(media[1].text,'(2/2)\n'+url);
});

test('QQ keeps a table including all cell formulas in one PNG between surrounding prose', async () => {
  const table = ['|算法|平均时间|最坏时间|空间|稳定性|','|:--|:-:|:-:|:-:|--:|',
    '|冒泡排序|$O(n^2)$|$O(n^2)$|$O(1)$|稳定|',
    '|快速排序|$O(n \\log n)$|$O(n^2)$|$O(\\log n)$|不稳定|'].join('\n');
  const source = '排序算法\n\n'+table+'\n\n表后 $x^2$';
  const parts = await formatReply(source);
  assert.equal(parts.length,3);
  const [before,image,after] = parts;
  assert.deepEqual(before,{text:'排序算法\n'});
  assert.deepEqual(after,{text:'\n表后 x²'});
  assert.ok('png' in image && image.source === table);
  assert.equal(image.png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(packReply(parts).length,1);
  assert.equal(packReply(parts)[0].text,'排序算法\n'+table+'\n表后 x²');
});

test('cell contents preserve escaped pipes, inline code, TeX, links, line breaks and empty cells', () => {
  const src = ['a | b | c','-- | -- | --','**A\\|B** | ' + '`$5\\|x$` | [说明][ref]<br>后',
    '|$5|$a_b$| |','','[ref]: https://example.org'].join('\n');
  const [span] = replySpans(src);
  assert.ok('table' in span);
  assert.deepEqual(span.table.rows[1],[['A|B'],['$5|x$'],['说明（https://example.org）\n后']]);
  assert.deepEqual(span.table.rows[2],[['$5'],[{tex:'a_b'}],[]]);
});

test('long tables page atomically and leave fenced table examples as code', async () => {
  const header = '| key | value |\n| --- | --- |';
  const table = header+'\n'+Array.from({length:62},(_,i)=>'| '+i+' | 内容 |').join('\n');
  const parts = await formatReply(table);
  assert.ok(parts.length >= 3);
  for (const [i,p] of parts.entries()) {
    assert.ok('png' in p && p.png.readUInt32BE(20) <= 1700);
    assert.equal(p.source,i===0?table:'');
  }
  const {renderTable} = await import('../src/table-renderer.js');
  const [span] = replySpans(table);
  assert.ok('table' in span);
  await assert.rejects(renderTable(span.table,1,8*1024*1024),/page limit/);
  const huge = header+'\n| x | '+'字'.repeat(3000)+' |';
  assert.deepEqual(await formatReply(huge+'\n\n正文'),[{text:huge+'\n\n正文'}]);
  const [code] = replySpans('~~~markdown\n'+header+'\n~~~');
  assert.ok('code' in code && code.code === header);
});

test('a long HTML rowspan continues on later PNGs with one source receipt and fenced HTML stays code', async () => {
  const header = '<thead><tr><th colspan="2">数据</th></tr><tr><th>分类</th><th>名称</th></tr></thead>';
  const rows = Array.from({length:40},(_,i)=>'<tr>'+(i===0?'<td rowspan="0">输出</td>':'')+'<td>项目 '+i+'</td></tr>').join('\n');
  const table = '<table>'+header+'\n\n<tbody>'+rows+'</tbody></table>';
  const parts = await formatReply(table);
  assert.ok(parts.length>=2);
  assert.ok(parts.every((p,i)=>'png' in p && p.source===(i===0?table:'') && p.png.readUInt32BE(20)<=1700));
  assert.deepEqual(replySpans('~~~html\n'+table+'\n~~~').map(s=>'code' in s),[true]);
  const broken = '<table><tr><td colspan="9999999999">原文</td></tr></table>';
  assert.deepEqual(await formatReply(broken),[{text:broken}]);
});

test('trajectory Markdown must match the rendered turn, prompt, completed replies and formulas', () => {
  const dom = 'DOM \\(x^2\\)';
  const run: ConversationReplies = {turn:2,prompt:'the question',ended:false,replies:[{id:'a',text:'Raw $x^2$',done:true}]};
  const read = (update: ConversationReplies) => structuredReplySource(update,2,'the  question',1,dom);
  assert.equal(read(run),'Raw $x^2$');
  for (const other of [{...run,turn:1}, {...run,prompt:'other'}, {...run,replies:[...run.replies,...run.replies]},
      {...run,replies:[{...run.replies[0],done:false}]}, {...run,replies:[{...run.replies[0],text:'old $y$'}]}])
    assert.equal(read(other),dom);
});
