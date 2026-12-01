import { Logger as YogaLogger } from 'graphql-yoga';
import type { Logger } from 'graphql-command-runner';

/** Yoga's logger, writing its warnings and errors to the service's logger and dropping the rest. */
export function yogaLogger(logger: Logger): YogaLogger {
  return new YogaLogger({
    level: 'warn',
    writers: [
      {
        write(level, attrs, msg) {
          const details = attrs && !Array.isArray(attrs) ? (attrs as Record<string, unknown>) : attrs ? { attrs } : undefined;
          if (level === 'error') logger.error(`graphql: ${msg ?? 'error'}`, details);
          else if (level === 'warn') logger.warn(`graphql: ${msg ?? 'warning'}`, details);
        },
      },
    ],
  });
}
