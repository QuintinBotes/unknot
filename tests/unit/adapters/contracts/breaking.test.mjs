// The built-in breaking-change diff for GraphQL and AsyncAPI, and how contract files are told apart (#535).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { breakingChanges, contractFormat, contractSurface } from '../../../../adapters/contracts/breaking.mjs';

const diff = (format, path, a, b) => breakingChanges(contractSurface(format, path, a), contractSurface(format, path, b));

test('contract files are told by extension, documents by their content', () => {
  assert.equal(contractFormat('a/b.proto'), 'proto');
  assert.equal(contractFormat('schema.graphqls'), 'graphql');
  assert.equal(contractFormat('api/Catalog.API.json', () => '{\n  "openapi": "3.0.1"'), 'openapi');
  assert.equal(contractFormat('events.yaml', () => 'asyncapi: 2.6.0\n'), 'asyncapi');
  assert.equal(contractFormat('config.yaml', () => 'name: app\n'), null);
  assert.equal(contractFormat('src/a.ts', () => 'openapi: 3'), null);
});

test('GraphQL: removed fields and enum values, tightened inputs and new required arguments break; new optional fields do not', () => {
  const v1 = 'type Query {\n  pets(first: Int): [Pet!]!\n}\ninput NewPet {\n  name: String!\n  tag: String\n}\nenum Kind { CAT DOG }\ntype Pet { id: ID! name: String }\n';
  assert.deepEqual(diff('graphql', 's.graphql', v1, v1.replace('type Pet { id: ID! name: String }', 'type Pet { id: ID! name: String nickname: String }')), []);
  assert.deepEqual(diff('graphql', 's.graphql', v1, v1.replace(' DOG', '').replace(' name: String }', ' }').replace('tag: String\n', 'tag: String!\n').replace('pets(first: Int)', 'pets(first: Int, after: String!)')).sort(), [
    'NewPet.tag: optional → required',
    'NewPet.tag: type String → String!',
    'Query.pets(after): new required element',
    'removed Pet.name',
    'removed enum value Kind.DOG',
  ]);
});

test('AsyncAPI: a removed channel and a removed message property break', () => {
  const v1 = 'asyncapi: 2.6.0\nchannels:\n  pets/created:\n    subscribe:\n      message:\n        payload:\n          type: object\n          properties:\n            id: { type: string }\n            owner: { type: string }\n  pets/deleted: {}\n';
  assert.deepEqual(diff('asyncapi', 'asyncapi.yaml', v1, v1.replace('            owner: { type: string }\n', '').replace('  pets/deleted: {}\n', '')), [
    'removed channel pets/deleted',
    'removed channels.pets/created.subscribe.message.payload.properties.owner',
  ]);
});
