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

const PROTO = 'syntax = "proto3";\npackage pets.v1;\nservice Pets {\n  rpc GetPet(GetPetRequest) returns (Pet) {}\n}\nmessage GetPetRequest { string id = 1; }\nmessage Pet {\n  string id = 1;\n  string owner = 2;\n}\n';

test('proto: a package change, a json_name and a field moved into a nested extend break; proto3 optional and a oneof do not', () => {
  const d = (to) => diff('proto', 'a.proto', PROTO, to);
  assert.deepEqual(d(PROTO.replace('pets.v1', 'pets.v2')), ['removed package pets.v1']);
  assert.deepEqual(d(PROTO.replace('string owner = 2;', 'string owner = 2 [json_name = "keeper"];')), ['field Pet.owner: type string = 2 → string = 2 json_name=keeper']);
  assert.deepEqual(d(PROTO.replace('  string owner = 2;\n', '  extend google.protobuf.FieldOptions {\n  string owner = 2;\n  }\n')), ['removed field Pet.owner']);
  assert.deepEqual(d(PROTO.replace('string owner = 2;', 'optional string owner = 2;')), []);
  assert.deepEqual(d(PROTO.replace('  string owner = 2;\n', '  oneof o {\n  string owner = 2;\n  }\n')), []);
});

const OAS = `openapi: 3.0.3
info: { title: Pets, version: '1' }
servers:
  - url: /v1
paths:
  /pets/{id}:
    get:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        '200':
          description: one pet
          content:
            application/json:
              schema:
                type: object
                required: [id, owner]
                properties:
                  id: { type: string }
                  owner: { type: string }
    put:
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                name: { type: string }
`;

test('OpenAPI: a moved server breaks; a renamed path variable does not; required-ness binds requests and responses in opposite directions', () => {
  const d = (to) => diff('openapi', 'o.yaml', OAS, to);
  assert.deepEqual(d(OAS.replace('url: /v1', 'url: /v2')), ['removed server /v1']);
  assert.deepEqual(d(OAS.replaceAll('{id}', '{petId}').replace('name: id,', 'name: petId,')), []);
  // A response may promise more, never less; a request may demand less, never more.
  assert.deepEqual(d(OAS.replace('required: [id, owner]', 'required: [id, owner, nick]').replace('owner: { type: string }', 'owner: { type: string }\n                  nick: { type: string }')), []);
  assert.deepEqual(d(OAS.replace('required: [id, owner]', 'required: [id]')), ['paths./pets/{id}.get.responses.200.content.application/json.schema.properties.owner: required → optional']);
  assert.deepEqual(d(OAS.replace('              type: object\n              properties:', '              type: object\n              required: [name]\n              properties:')), ['paths./pets/{id}.put.requestBody.content.application/json.schema.properties.name: optional → required']);
});

test('a document is a contract only by a top-level key, or as a schema split out under a contract\'s directory', () => {
  assert.equal(contractFormat('api.json', () => JSON.stringify({ info: { title: 'x' }, openapi: '3.0.0', paths: {} })), 'openapi');
  assert.equal(contractFormat('package.json', () => JSON.stringify({ name: 'app', scripts: { openapi: 'gen' } })), null);
  assert.equal(contractFormat('deploy.yaml', () => 'service:\n  openapi: ./api.yaml\n'), null);
  const files = {
    'api/openapi.yaml': 'openapi: 3.0.0\npaths: {}\n',
    'api/schemas/pet.yaml': 'type: object\nproperties:\n  owner: { type: string }\n',
    'api/package.json': '{"type":"module"}',
    'other/pet.yaml': 'type: object\nproperties:\n  owner: { type: string }\n',
  };
  const read = (p) => files[p] ?? null;
  const list = (dir) => Object.keys(files).filter((p) => p.slice(0, p.lastIndexOf('/') + 1) === (dir ? `${dir}/` : ''));
  assert.equal(contractFormat('api/schemas/pet.yaml', read, list), 'openapi');
  assert.equal(contractFormat('other/pet.yaml', read, list), null);
  assert.equal(contractFormat('api/package.json', read, list), null);
  assert.deepEqual(diff('openapi', 'api/schemas/pet.yaml', files['api/schemas/pet.yaml'], 'type: object\nproperties: {}\n'), ['removed properties.owner']);
});

test('GraphQL: an output may gain a non-null but not lose one; a dropped interface breaks', () => {
  const G = 'interface Node { id: ID! }\ntype Query {\n  pet(id: ID!): Pet\n}\ntype Pet implements Node {\n  id: ID!\n  name: String\n}\n';
  assert.deepEqual(diff('graphql', 's.graphql', G, G.replace('name: String', 'name: String!')), []);
  assert.deepEqual(diff('graphql', 's.graphql', G, G.replace('id: ID!\n  name', 'id: ID\n  name')), ['Pet.id: required → optional']);
  assert.deepEqual(diff('graphql', 's.graphql', G, G.replace(' implements Node', '')), ['removed Pet implements Node']);
});

// One schema sent in a request body and the same schema received in a response (#571).
const LIMITS = `openapi: 3.0.3
info: { title: Users, version: '1' }
paths:
  /users:
    post:
      parameters:
        - { name: page, in: query, schema: { type: integer, minimum: 1 } }
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                name: { type: string, maxLength: 100 }
                age: { type: integer, minimum: 0 }
                kind: { type: string, enum: [a, b] }
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  name: { type: string, maxLength: 100 }
                  age: { type: integer, minimum: 0 }
                  kind: { type: string, enum: [a, b] }
`;

test('OpenAPI: narrowing a constraint breaks a request and widening one breaks a response, never the other way round', () => {
  const d = (to) => diff('openapi', 'o.yaml', LIMITS, to);
  const [req, res] = LIMITS.split("'200'");
  const inRequest = (from, to) => d(`${req.replace(from, to)}'200'${res}`);
  const inResponse = (from, to) => d(`${req}'200'${res.replace(from, to)}`);
  const body = 'paths./users.post.requestBody.content.application/json.schema.properties';
  const reply = 'paths./users.post.responses.200.content.application/json.schema.properties';
  const narrowings = [['maxLength: 100', 'maxLength: 10'], ['minimum: 0', 'minimum: 18'], ['maxLength: 100', 'maxLength: 100, pattern: "^[a-z]+$"'], ['enum: [a, b]', 'enum: [a]']];
  assert.deepEqual(narrowings.map(([from, to]) => inRequest(from, to)), [
    [`${body}.name constraints: maxLength 100 → 10`],
    [`${body}.age constraints: minimum 0 → 18`],
    [`${body}.name constraints: pattern (none) → "^[a-z]+$"`],
    [`${body}.kind constraints: enum ["a","b"] → ["a"]`],
  ]);
  assert.deepEqual(d(LIMITS.replace('minimum: 1', 'minimum: 5')), ['POST /users parameter query.page constraints: minimum 1 → 5']);
  // The same narrowing on what a client receives breaks nothing; nor does widening what it sends.
  assert.deepEqual(narrowings.map(([from, to]) => inResponse(from, to)), [[], [], [], []]);
  assert.deepEqual(inRequest('enum: [a, b]', 'enum: [a, b, c]'), []);
  assert.deepEqual(inRequest('maxLength: 100', 'maxLength: 200'), []);
  assert.deepEqual(inResponse('enum: [a, b]', 'enum: [a, b, c]'), [`${reply}.kind constraints: enum ["a","b"] → ["a","b","c"]`]);
  assert.deepEqual(inResponse('type: string, maxLength: 100', 'type: string'), [`${reply}.name constraints: maxLength 100 → (none)`]);
  // A new property brings its constraints with it.
  assert.deepEqual(inRequest('kind: { type: string, enum: [a, b] }', 'kind: { type: string, enum: [a, b] }\n                nick: { type: string, maxLength: 5 }'), []);
});

test('OpenAPI: a path item split into its own file is a contract, and removing its operation breaks', () => {
  const files = {
    'api/openapi.yaml': "openapi: 3.0.0\npaths:\n  /u: { $ref: './paths/u.yaml' }\n",
    'api/paths/u.yaml': 'get:\n  responses: { "200": { description: ok } }\npost:\n  responses: { "200": { description: ok } }\n',
  };
  const read = (p) => files[p] ?? null;
  const list = (dir) => Object.keys(files).filter((p) => p.slice(0, p.lastIndexOf('/') + 1) === (dir ? `${dir}/` : ''));
  assert.equal(contractFormat('api/paths/u.yaml', read, list), 'openapi');
  assert.deepEqual(diff('openapi', 'api/paths/u.yaml', files['api/paths/u.yaml'], 'get:\n  responses: { "200": { description: ok } }\n'), ['removed POST']);
  // Dropping the reference drops every operation behind it.
  assert.deepEqual(diff('openapi', 'api/openapi.yaml', files['api/openapi.yaml'], 'openapi: 3.0.0\npaths: {}\n'), ['removed path /u']);
});
