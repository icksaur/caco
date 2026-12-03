/**
 * Toast notification system
 * 
 * Floating notifications above chat input for errors or info
 * that shouldn't interrupt the chat flow.
 * 
 * Features:
 * - Floats above input, doesn't displace chat messages
 * - Can be dismissed manually (click X)
 * - Optional auto-hide with configurable duration
 * - Supports types: error (default), success, info
 */

let toastTimeout: number | null = null;

export type ToastType = 'error' | 'success' | 'info';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  type?: ToastType;
  autoHideMs?: number;
  /** Buttons shown after the message; replaced by the next toast. */
  actions?: ToastAction[];
}

/**
 * Show a toast notification
 */
export function showToast(message: string, options: ToastOptions | number = {}): void {
  const toast = document.getElementById('toast');
  const messageSpan = toast?.querySelector('.toast-message');
  
  if (!toast || !messageSpan) return;
  
  // Support legacy call with just autoHideMs number
  const opts: ToastOptions = typeof options === 'number' 
    ? { autoHideMs: options } 
    : options;
  const { type = 'error', autoHideMs = 0, actions = [] } = opts;
  
  // Clear any pending auto-hide
  if (toastTimeout) {
    clearTimeout(toastTimeout);
    toastTimeout = null;
  }
  
  // Set type class
  toast.classList.remove('toast-error', 'toast-success', 'toast-info');
  toast.classList.add(`toast-${type}`);
  
  messageSpan.textContent = message;
  renderActions(toast, actions);
  toast.classList.remove('hidden');
  
  // Auto-hide after delay if specified
  if (autoHideMs > 0) {
    toastTimeout = window.setTimeout(() => hideToast(), autoHideMs);
  }
}

function renderActions(toast: HTMLElement, actions: ToastAction[]): void {
  let box = toast.querySelector<HTMLElement>('.toast-actions');
  if (!actions.length) {
    box?.remove();
    return;
  }
  if (!box) {
    box = document.createElement('span');
    box.className = 'toast-actions';
    toast.querySelector('.toast-message')?.after(box);
  }
  box.textContent = '';
  for (const a of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = a.label;
    btn.addEventListener('click', () => a.onClick());
    box.appendChild(btn);
  }
}

/**
 * Hide the toast notification
 */
export function hideToast(): void {
  const toast = document.getElementById('toast');
  if (toast) {
    toast.classList.add('hidden');
  }
  
  if (toastTimeout) {
    clearTimeout(toastTimeout);
    toastTimeout = null;
  }
}

/**
 * Check if toast is currently visible
 */
export function isToastVisible(): boolean {
  const toast = document.getElementById('toast');
  return toast ? !toast.classList.contains('hidden') : false;
}
