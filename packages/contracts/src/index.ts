import type { components, paths } from './api';

export type { components, paths };
export type Schemas = components['schemas'];
export type Me = Schemas['Me'];
export type Preferences = Schemas['Preferences'];
export type ModelProfile = Schemas['ModelProfileOut'];
export type ProfileInput = Schemas['ProfileInput'];
export type ExtensionTokens = Schemas['ExtensionTokens'];
export type ExtensionLatest = Schemas['ExtensionLatest'];
export type Job = Schemas['JobOut'];
export type JobCreateOut = Schemas['JobCreateOut'];
export type SourceTrackOut = Schemas['SourceTrackOut'];
export type ModelProfileList = Schemas['ModelProfileList'];
export type ErrorBody = Schemas['ErrorBody'];
export type ResolveOut = Schemas['ResolveOut'];
export type VideoResolveIn = Schemas['VideoResolve'];
export type LanguageList = Schemas['LanguageList'];
export type DomainList = Schemas['DomainList'];
export type Health = Schemas['Health'];
export type Snapshot = Schemas['SnapshotOut'];
export type SavedVersion = Schemas['SavedVersion'];
export type MatchOut = Schemas['MatchOut'];
export type VersionCuesOut = Schemas['VersionCuesOut'];
export type ReuseOut = Schemas['ReuseOut'];

export * from './client';
export * from './sse';
export * from './events';
