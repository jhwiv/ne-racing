export function pickId({ track, date, race, engine, pp }) {
  return `${String(track).toUpperCase()}:${date}:${parseInt(race, 10)}:${String(engine).toLowerCase()}:${parseInt(pp, 10)}`;
}

export function outcomeKeyFromPickKey(pickKey) {
  return String(pickKey).replace(/^pick:/, 'outcome:');
}

export function pickKeyFromParts(parts) {
  return `pick:${pickId(parts)}`;
}
