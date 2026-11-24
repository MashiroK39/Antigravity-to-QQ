import { $ } from './dom.js';
import { uiText } from '../i18n/index.js';
export function createNotice() {
    let noticeTimer;
    function say(text, bad = false) {
        clearTimeout(noticeTimer);
        noticeTimer = undefined;
        const notice = $('notice');
        uiText(notice, text);
        notice.style.display = 'block';
        notice.style.background = bad ? '#713b42' : '#304b64';
        if (!bad)
            noticeTimer = setTimeout(() => { notice.style.display = 'none'; uiText(notice, ''); noticeTimer = undefined; }, 3000);
    }
    return say;
}
