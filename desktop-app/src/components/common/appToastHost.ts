// One fixed stack for every page-level toast. Separate fixed layers in the same corner cover each other,
// and an error toast stays until it is closed, so a later toast from another surface must line up below it.
let host: HTMLElement | null = null;

export const getAppToastHost = (): HTMLElement => {
    if (host?.isConnected) return host;
    // A hot-reloaded module starts with no host of its own: reuse the one already on the page.
    host = document.querySelector<HTMLElement>('body > .app-toast-stack');
    if (host) return host;
    host = document.createElement('div');
    host.className = 'app-toast-stack';
    document.body.appendChild(host);
    return host;
};
