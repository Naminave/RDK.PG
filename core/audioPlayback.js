export function playAudioForCurrentLoad(audioElement, loadToken, getCurrentLoadToken, reportError) {
  audioElement.play().catch((error) => {
    if (loadToken !== getCurrentLoadToken()) return;
    reportError(error);
  });
}

export function isCurrentAudioEndedEvent(audioElement, loadedToken, loadToken) {
  return audioElement.ended && loadedToken === loadToken;
}
