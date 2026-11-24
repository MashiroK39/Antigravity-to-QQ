const $ = id => document.getElementById(id);
function elem(tag, text, cls) { const e = document.createElement(tag); e.textContent = text; if (cls)
    e.className = cls; return e; }
export { $, elem };
