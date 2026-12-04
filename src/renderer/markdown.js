// Tiny, safe Markdown renderer for Diwa answers (escapes all HTML first).
(function () {
    const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    function inline(s) {
        const codes = [];
        s = s.replace(/`([^`]+)`/g, (_, c) => {
            codes.push(c);
            return `\u0000${codes.length - 1}\u0000`;
        });
        s = s
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/__([^_]+)__/g, '<strong>$1</strong>')
            .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
            .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="#" data-link="$2">$1</a>');
        return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
    }

    function render(md) {
        const src = esc(String(md || '').replace(/\r\n/g, '\n'));
        const lines = src.split('\n');
        const out = [];
        let list = null; // 'ul' | 'ol'
        let para = [];

        const flushPara = () => {
            if (para.length) out.push(`<p>${inline(para.join('<br>'))}</p>`);
            para = [];
        };
        const closeList = () => {
            if (list) out.push(`</${list}>`);
            list = null;
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const fence = line.match(/^\s*```\s*([\w+#-]*)/);
            if (fence) {
                flushPara();
                closeList();
                const buf = [];
                i++;
                while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
                out.push(`<pre><code data-lang="${fence[1] || ''}">${buf.join('\n')}</code></pre>`);
                continue;
            }
            const h = line.match(/^(#{1,4})\s+(.*)$/);
            if (h) {
                flushPara();
                closeList();
                const lvl = Math.min(4, h[1].length + 2);
                out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`);
                continue;
            }
            const ul = line.match(/^\s*[-*•]\s+(.*)$/);
            const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
            if (ul || ol) {
                flushPara();
                const kind = ul ? 'ul' : 'ol';
                if (list !== kind) {
                    closeList();
                    out.push(`<${kind}>`);
                    list = kind;
                }
                out.push(`<li>${inline((ul || ol)[1])}</li>`);
                continue;
            }
            if (!line.trim()) {
                flushPara();
                closeList();
                continue;
            }
            closeList();
            para.push(line);
        }
        flushPara();
        closeList();
        return out.join('');
    }

    window.DiwaMarkdown = { render };
})();
