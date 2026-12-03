import { LogLevel } from "@nestjs/common";

/**
 * Nest log levels: everything in development; in production no verbose or debug messages, which are written once per
 * node request (at full fleet about 1.6 GB of log a day, which filled the main instance's disk on 2 December).
 */
export function productionLogLevels(dev: boolean): LogLevel[] | undefined {
    return dev ? undefined : ["log", "warn", "error", "fatal"];
}
