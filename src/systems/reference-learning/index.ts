export {
  PREFERENCE_FEATURE_NAMES,
  blendMomentScore,
  computeFoldStats,
  predictMomentPreference,
  prepareObservations,
  standardizeRows,
  toNumericVector,
  trainCVGatedPreferenceModel,
  type NormalizationStats,
} from './preference-engine.ts';
export { ReferenceLearningService } from './reference-learning-service.ts';
export type {
  FeedbackObservation,
  FeedbackObservationInput,
  MomentFeatureVector,
  ReferenceAnalysisProfile,
  ReferenceObservedCharacteristics,
  StyleComparisonResult,
  TrainedPreferenceModel,
} from './types.ts';
