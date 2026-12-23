/** The isolated composition replaces only the session and HTTP host boundaries. */
export function apply(ctx) {
  const routes = new Map()
  ctx.provide('paperTestRoutes', routes)
  const messages = []
  ctx.provide('paperTestMessages', messages)
  ctx.provide('agents', { get: () => ({ followup: message => messages.push(message) }) })
  ctx.provide('sessionPersistence', { stat: async id => ({ id }) })
  ctx.provide('connection', {
    fetch: {
      register(route) {
        return ctx.effect(() => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        })
      },
    },
  })
}
