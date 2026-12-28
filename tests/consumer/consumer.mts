// A consumer of the package by its name, through package.json#exports under nodenext: every subpath resolves
// to its types (tsd imports the files by path, which no consumer does). Type-checked by `pnpm test:types`.

import * as entry0 from '@alexify/syncom';
import * as entry1 from '@alexify/syncom/wrpc';
import * as entry2 from '@alexify/syncom/contracts';
import * as entry3 from '@alexify/syncom/idb';
import * as entry4 from '@alexify/syncom/sqlite';
import * as entry5 from '@alexify/syncom/mongodb';
import * as entry6 from '@alexify/syncom/engines';
import * as entry7 from '@alexify/syncom/search';
import * as entry8 from '@alexify/syncom/order';
import * as entry9 from '@alexify/syncom/undo';
import * as entry10 from '@alexify/syncom/branch';
import * as entry11 from '@alexify/syncom/presence';
import * as entry12 from '@alexify/syncom/inspect';
import * as entry13 from '@alexify/syncom/editor';
import * as entry14 from '@alexify/syncom/store';
import * as entry15 from '@alexify/syncom/prosemirror';
import * as entry16 from '@alexify/syncom/codemirror';
import * as entry17 from '@alexify/syncom/all';
import * as entry18 from '@alexify/syncom/text';
import * as entry19 from '@alexify/syncom/tree';
import * as entry20 from '@alexify/syncom/signing';
import * as entry21 from '@alexify/syncom/chain';
import * as entry22 from '@alexify/syncom/encryption';
import * as entry23 from '@alexify/syncom/memory';
import * as entry24 from '@alexify/syncom/layered';
import * as entry25 from '@alexify/syncom/sync';
import * as entry26 from '@alexify/syncom/schema';
import * as entry27 from '@alexify/syncom/telemetry';
import * as entry28 from '@alexify/syncom/query';
import * as entry29 from '@alexify/syncom/versions';
import * as entry30 from '@alexify/syncom/local';
import * as entry31 from '@alexify/syncom/state';
import * as entry32 from '@alexify/syncom/dump';
import * as entry33 from '@alexify/syncom/pipeline';
import * as entry34 from '@alexify/syncom/cleanup';
import * as entry35 from '@alexify/syncom/connector';
import * as entry36 from '@alexify/syncom/connector/couchdb';
import * as entry37 from '@alexify/syncom/connector/graphql';
import * as entry38 from '@alexify/syncom/connector/mongodb';
import * as entry39 from '@alexify/syncom/connector/supabase';
import * as entry40 from '@alexify/syncom/connector/firestore';
import * as entry41 from '@alexify/syncom/connector/appwrite';
import * as entry42 from '@alexify/syncom/connector/gdrive';
import * as entry43 from '@alexify/syncom/connector/onedrive';
import * as entry44 from '@alexify/syncom/shared';
import * as entry45 from '@alexify/syncom/attachments';
import * as entry46 from '@alexify/syncom/testing';
import * as entry47 from '@alexify/syncom/mcp';
import * as entry48 from '@alexify/syncom/blobs';
import * as entry49 from '@alexify/syncom/s3';
import * as entry50 from '@alexify/syncom/quill';
import * as entry51 from '@alexify/syncom/locks';
import * as entry52 from '@alexify/syncom/mql';
import * as entry53 from '@alexify/syncom/host';
import * as entry54 from '@alexify/syncom/hubs';
import * as entry55 from '@alexify/syncom/replication';
import * as entry56 from '@alexify/syncom/fs';

export const entries: object[] = [
  entry0,
  entry1,
  entry2,
  entry3,
  entry4,
  entry5,
  entry6,
  entry7,
  entry8,
  entry9,
  entry10,
  entry11,
  entry12,
  entry13,
  entry14,
  entry15,
  entry16,
  entry17,
  entry18,
  entry19,
  entry20,
  entry21,
  entry22,
  entry23,
  entry24,
  entry25,
  entry26,
  entry27,
  entry28,
  entry29,
  entry30,
  entry31,
  entry32,
  entry33,
  entry34,
  entry35,
  entry36,
  entry37,
  entry38,
  entry39,
  entry40,
  entry41,
  entry42,
  entry43,
  entry44,
  entry45,
  entry46,
  entry47,
  entry48,
  entry49,
  entry50,
  entry51,
  entry52,
  entry53,
  entry54,
  entry55,
  entry56,
];
