import type { Plugin } from 'graphql-yoga';

// Yoga always installs its health check (no option turns it off). It answers
// 200 to any request whose URL ends with the endpoint, `/graphql?x=/health`
// included, from `onRequest`, so it would skip every check this surface makes
// after the token. Nothing here needs it: the host owns liveness.

/** True for Yoga 6.1.1's health check plugin: an `onRequest` that answers with its `x-yoga-id` header. */
function isYogaHealthCheck(plugin: unknown): boolean {
  const onRequest = (plugin as { onRequest?: unknown } | null)?.onRequest;
  return typeof onRequest === 'function' && Function.prototype.toString.call(onRequest).includes('x-yoga-id');
}

/**
 * Takes Yoga's health check out of the plugin list. It throws at startup if
 * it finds none, so a Yoga upgrade that changes the check can't quietly bring
 * it back.
 */
export function useNoHealthCheck(): Plugin {
  return {
    onPluginInit({ plugins }) {
      let removed = 0;
      for (let i = 0; i < plugins.length; i++) {
        // Replaced in place: removing would shift the list Yoga is iterating.
        if (isYogaHealthCheck(plugins[i])) {
          plugins[i] = {};
          removed++;
        }
      }
      if (removed !== 1) throw new Error(`Expected to find Yoga's health check once, found it ${removed} times`);
    },
  };
}
