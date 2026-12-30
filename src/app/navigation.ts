type Guard = () => boolean;

let guard: Guard | null = null;

export function setNavigationGuard(next: Guard | null): void {
  guard = next;
}

export function confirmNavigation(): boolean {
  if (!guard) return true;
  return guard();
}

export function isGuardActive(): boolean {
  return guard !== null;
}
