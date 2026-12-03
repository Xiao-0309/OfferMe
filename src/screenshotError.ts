export function screenshotErrorMessage(error: unknown, zh: boolean): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('SCREEN_PERMISSION')) {
    return zh
      ? '截图请求被 macOS 拒绝。请退出并重新打开 OfferMe；若仍失败，到“系统设置 → 隐私与安全性 → 录屏与系统录音”检查 OfferMe。'
      : 'macOS denied the capture request. Quit and reopen OfferMe; if it persists, check OfferMe in System Settings → Privacy & Security → Screen & System Audio Recording.';
  }
  if (message.includes('SCREEN_SOURCE_MISSING')) {
    return zh
      ? '未找到所选屏幕的截图源。请重新选择截图屏幕，或断开并重连外接屏。'
      : 'The selected display is unavailable for capture. Select the display again, or reconnect the external monitor.';
  }
  return zh ? '截图失败。请重新选择截图屏幕后重试。' : 'Screen capture failed. Select the display again and retry.';
}
