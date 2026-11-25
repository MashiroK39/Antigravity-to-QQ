import { $ } from './dom.js';
import { uiText } from '../i18n/index.js';
export function createNotice() {
    let noticeTimer;
    let hovered = false;
    let currentDuration = 3000;
    function schedule(delay = currentDuration) {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
        if (!hovered)
            noticeTimer = setTimeout(hide, delay);
    }
    function hide() {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
        const notice = $('notice');
        if (!notice)
            return;
        notice.style.display = 'none';
        delete notice.dataset.tone;
        uiText(notice, '');
    }
    const el = $('notice');
    if (el) {
        el.addEventListener('click', hide);
        el.addEventListener('mouseenter', () => {
            hovered = true;
            clearTimeout(noticeTimer);
            noticeTimer = undefined;
        });
        el.addEventListener('mouseleave', () => {
            hovered = false;
            if (el.style.display === 'block')
                schedule(1500);
        });
    }
    window.addEventListener('pagehide', () => {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
    });
    function say(text, bad = false) {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
        const notice = $('notice');
        uiText(notice, text);
        notice.dataset.tone = bad ? 'error' : 'info';
        notice.style.display = 'block';
        currentDuration = bad ? 5000 : 3000;
        schedule(currentDuration);
    }
    return say;
}
