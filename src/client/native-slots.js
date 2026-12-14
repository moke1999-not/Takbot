// Public Tak Bot extension points. The active sidebar.workspaces entry owns
// these declarations; native DSH SlotRegistry owns authorization and lifetime.
export const NATIVE_SIDEBAR_SLOTS = Object.freeze({
  'ds-bot.sidebar.footer.action': Object.freeze({ kind: 'list', scope: 'root' }),
})

export function nativeSidebarChildren() {
  return { ...NATIVE_SIDEBAR_SLOTS }
}

// Call only from the declaring entry's React subtree with its renderSlot prop.
// No registry lookup, portal, global state, or consumer-specific branching.
export function createNativeSlot(h) {
  if (typeof h !== 'function') throw new Error('ds-bot: native slot requires owner React.createElement')
  return function NativeSlot({ name, renderSlot, wide, mode }) {
  if (!Object.hasOwn(NATIVE_SIDEBAR_SLOTS, name)) throw new Error(`ds-bot: unknown native slot "${name}"`)
  if (typeof renderSlot !== 'function') throw new Error('ds-bot: native slot requires owner renderSlot')
  const owner = { apiVersion: 1, placement: name, wide: wide === true, rail: wide !== true, mode }
  return h('div', {
    className: 'bt-native-slot', 'data-ds-bot-native-slot': name,
    'data-ds-bot-native-wide': String(owner.wide),
  }, renderSlot(name, owner))
  }
}
