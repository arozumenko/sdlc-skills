export function displayName(player) {
  return `${player.first} ${player.last.charAt(0)}.`;
}

export function activePlayers(roster) {
  return roster.players.filter((p) => p.active);
}
