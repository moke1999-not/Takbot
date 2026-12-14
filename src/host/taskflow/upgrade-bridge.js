// Resolve the live provider for each call; unloading it must not restore the
// old publication permissions for skills already admitted to sharing.
export function bindUpgradePolicy(knowledge, ctx, groups = () => []) {
  const instance = () => {
    const provider = typeof ctx.get === 'function' ? ctx.get('skillUpgradePolicy') : null
    return provider?.forKnowledge(knowledge, { groups }) ?? null
  }
  Object.defineProperty(knowledge, 'skillUpgradePolicy', {
    configurable: true, get() { return instance()?.policy ?? null },
  })
  Object.defineProperty(knowledge, 'sharedSkillLibrary', {
    configurable: true, get() { return instance()?.library ?? null },
  })
}
