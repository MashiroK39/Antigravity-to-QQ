import type { OneBotServer } from './onebot.js';
import type { Route } from './types.js';
type State = {
    route: Route;
    owners: Set<string>;
    sent?: boolean;
    sentAt: number;
    failed: boolean;
    attempted?: boolean;
    work?: Promise<void>;
};
/** Per-peer ownership prevents an old task's cleanup from clearing a new task. */
export class TypingIndicator {
    private states = new Map<string, State>();
    private timer?: NodeJS.Timeout;
    constructor(private qq: OneBotServer, private enabled: () => boolean, private intervalMs = 5000) { }
    begin(id: string, route: Route): void {
        if (route.kind !== 'private' || !this.enabled() || typeof this.qq.setInputStatus !== 'function')
            return;
        const key = route.selfId + ':' + route.userId;
        let state = this.states.get(key);
        if (!state) {
            state = { route, owners: new Set(), sentAt: 0, failed: false };
            this.states.set(key, state);
        }
        state.owners.add(id);
        this.drive(key, state);
        if (!this.timer) {
            this.timer = setInterval(() => this.refresh(), this.intervalMs);
            this.timer.unref();
        }
    }
    end(id: string): void {
        for (const [key, state] of this.states) {
            if (state.owners.delete(id))
                this.drive(key, state);
        }
        this.clearIdleTimer();
    }
    sync(): void {
        if (!this.enabled())
            for (const state of this.states.values())
                state.owners.clear();
        this.refresh();
    }
    private refresh(): void {
        for (const [key, state] of this.states) {
            if (!this.enabled())
                state.owners.clear();
            this.drive(key, state);
        }
        this.clearIdleTimer();
    }
    private clearIdleTimer(): void {
        if (![...this.states.values()].some(state => state.owners.size)) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }
    private drive(key: string, state: State): void {
        if (state.work)
            return;
        state.work = (async () => {
            for (;;) {
                const typing = state.owners.size > 0 && this.enabled();
                if (typing && state.failed)
                    return;
                if (state.sent === typing && (!typing || Date.now() - state.sentAt < this.intervalMs))
                    return;
                try {
                    state.attempted = typing;
                    await this.qq.setInputStatus(state.route, typing);
                    state.sent = typing;
                    state.sentAt = Date.now();
                }
                catch {
                    if (!state.failed)
                        this.qq.emit('warning', { reason: 'input-status-unavailable', selfId: state.route.selfId });
                    state.failed = true;
                    state.sent = undefined;
                    // One failed refresh ends this peer's best-effort updates for the
                    // current work. Cleanup still attempts to clear an uncertain state.
                    if (typing && state.owners.size === 0)
                        continue;
                    return;
                }
            }
        })().finally(() => {
            state.work = undefined;
            const desired = state.owners.size > 0 && this.enabled();
            if (!state.owners.size && (state.sent === false || (state.failed && state.attempted === false)))
                this.states.delete(key);
            else if (state.sent !== desired && (desired ? !state.failed : state.attempted !== false))
                this.drive(key, state);
            this.clearIdleTimer();
        });
    }
    async close(): Promise<void> {
        for (const state of this.states.values())
            state.owners.clear();
        this.refresh();
        while ([...this.states.values()].some(state => state.work))
            await Promise.all([...this.states.values()].map(state => state.work));
    }
}
