'use strict';

// Return the first minimum under a consistent comparison, retaining input
// order on ties. Exactly n-1 comparisons for a nonempty dense candidate array.
// The caller's array and entries are never rearranged.
function stableMinimum(items, compare) {
  if (items.length === 0) return undefined;
  let best = items[0];
  for (let i = 1; i < items.length; i += 1) {
    if (compare(items[i], best) < 0) best = items[i];
  }
  return best;
}

module.exports = stableMinimum;
