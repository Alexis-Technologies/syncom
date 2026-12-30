import { expectAssignable, expectError, expectType } from 'tsd';
import { createTelemetry as wrpcTelemetry } from '@alexify/wrpc/telemetry';
import { telemetry, createTelemetry } from '../src/telemetry/telemetry.js';
import type { Plugin, SyncomTelemetryWriter, WrpcTelemetryLike } from '../src/telemetry/telemetry.js';
import { createDatabase } from '../index.js';
import type { OpLogOptions, StorageOptions } from '../index.js';

expectType<Plugin>(telemetry);
const writer = createTelemetry({ api: {} });
expectType<SyncomTelemetryWriter>(writer);
expectType<boolean>(writer.enabled);
expectType<number>(writer.withSpan('syncom.commit', {}, () => 1));
expectType<void | undefined>(writer.recordCommit?.('set', 'applied', 1, 'fast'));
expectType<void | undefined>(writer.recordHandleFlush?.('ok'));
expectAssignable<StorageOptions>({ telemetry: writer });
expectAssignable<StorageOptions>({ plugins: [telemetry], telemetry: { api: {} } });
await createDatabase({ plugins: [telemetry], telemetry: { includeIdentity: false } });

// wrpc's own value, as its clients take it: the same one for the database.
const wire = wrpcTelemetry({ includeIdentity: false });
expectAssignable<WrpcTelemetryLike>(wire);
expectAssignable<StorageOptions>({ plugins: [telemetry], telemetry: wire });
expectAssignable<OpLogOptions>({ telemetry: wire });
expectType<SyncomTelemetryWriter>(createTelemetry(wire));
expectError(createTelemetry({ options: 1, client: () => ({}) }));
