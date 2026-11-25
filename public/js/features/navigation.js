export function createNavigation(context) {
    const { state } = context;
    const featurePanels = [...document.querySelectorAll('#feature-content>[data-feature]')];
    const featureButtons = [...document.querySelectorAll('#feature-nav [data-panel]')];
    function activateFeature(id, remember = true) {
        if (!featurePanels.some(panel => panel.id === id))
            return;
        for (const panel of featurePanels)
            panel.hidden = panel.id !== id;
        for (const button of featureButtons) {
            const active = button.dataset.panel === id;
            button.classList.toggle('active', active);
            if (active)
                button.setAttribute('aria-current', 'page');
            else
                button.removeAttribute('aria-current');
        }
        if (remember)
            try {
                localStorage.setItem('agyQQActivePanel', id);
            }
            catch { }
        if (id === 'qq-sessions' && state.current)
            void context.sessions.refreshPrivateHistories(true);
    }
    let savedFeature;
    try {
        savedFeature = localStorage.getItem('agyQQActivePanel');
    }
    catch { }
    activateFeature(featurePanels.some(panel => panel.id === savedFeature) ? savedFeature : 'task-history', false);
    for (const button of featureButtons)
        button.addEventListener('click', () => activateFeature(button.dataset.panel));
    const themeToggle = document.getElementById('theme-toggle');
    if (themeToggle) {
        let theme = 'light';
        try {
            if (localStorage.getItem('agyQQTheme') === 'dark')
                theme = 'dark';
        }
        catch { }
        const applyTheme = (next, remember = true) => {
            theme = next === 'dark' ? 'dark' : 'light';
            document.documentElement.dataset.theme = theme;
            themeToggle.setAttribute('aria-pressed', String(theme === 'dark'));
            if (remember)
                try {
                    localStorage.setItem('agyQQTheme', theme);
                }
                catch { }
        };
        applyTheme(theme, false);
        themeToggle.addEventListener('click', () => applyTheme(theme === 'dark' ? 'light' : 'dark'));
    }
    return { activateFeature };
}
