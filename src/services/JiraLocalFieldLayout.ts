import type { Request } from './ConfluenceService';

type FieldSelection = {projectId: string; issueTypeId: string; fieldId: string};
type LayoutField = {fieldItemId: string; key: string; name: string; availability?: {
  context?: {id?: string; layoutOwnerIds?: string[]}; isHiddenIn?: {__typename: string; layoutOwnerId?: string}[];
  displayConditions?: unknown; isHiddenByAppAccessRules?: boolean;
}};
type LayoutItem = {fieldItemId?: string; containerPosition?: number; items?: {nodes?: LayoutItem[]}};
type LayoutResult = {data?: {issueLayoutConfiguration?: {
  issueLayoutResult?: {id: string; containers?: {containerType: string; items?: {nodes?: LayoutItem[]}}[]};
  metadata?: {configuration?: {items?: {nodes?: LayoutField[]}}};
}}; errors?: {message: string}[]};

// This query reads the same layout and availability metadata Jira uses in Work types settings.
const layoutQuery = `query ToolkitReadFieldLayout($projectId: Long!, $issueTypeId: Long!) {
  issueLayoutConfiguration(issueLayoutKey: {projectId: $projectId, extraDefinerId: $issueTypeId}, type: ISSUE_VIEW) {
    ... on JiraIssueLayoutConfigurationResult {
      issueLayoutResult {
        id
        containers {
          containerType
          items {
            nodes {
              ... on JiraIssueItemFieldItem { fieldItemId containerPosition }
              ... on JiraIssueItemTabContainer { items { nodes { ... on JiraIssueItemFieldItem { fieldItemId containerPosition } } } }
            }
          }
        }
      }
      metadata {
        configuration {
          items {
            nodes {
              ... on JiraIssueLayoutFieldItemConfiguration {
                fieldItemId key name
                availability {
                  context { id layoutOwnerIds }
                  isHiddenIn { __typename ... on JiraIssueLayoutFieldConfigurationHiddenInLayoutOwner { layoutOwnerId } }
                  displayConditions
                  isHiddenByAppAccessRules
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export async function inspectJiraLocalFieldLayout(request: <T>(request: Request) => Promise<T>, selection: FieldSelection) {
  const {projectId, issueTypeId, fieldId} = selection;
  const result = await request<LayoutResult>({path: '/rest/gira/1/', method: 'POST',
    query: {operation: 'ToolkitReadFieldLayout'}, body: {operationName: 'ToolkitReadFieldLayout', query: layoutQuery,
      variables: {projectId, issueTypeId}}});
  const configuration = result.data?.issueLayoutConfiguration;
  if (result.errors?.length || !configuration?.issueLayoutResult || !configuration.metadata) {
    throw new Error(result.errors?.[0]?.message || 'Jira did not return the requested work type layout.');
  }
  const field = configuration.metadata.configuration?.items?.nodes?.find(node => node.key === fieldId);
  const locations = (configuration.issueLayoutResult.containers ?? []).flatMap(({containerType, items}) =>
    (items?.nodes ?? []).flatMap(item => [item, ...(item.items?.nodes ?? [])])
      .filter(item => field && item.fieldItemId === field.fieldItemId)
      .map(item => ({section: containerType, position: item.containerPosition})));
  return {...selection, layoutId: configuration.issueLayoutResult.id, configured: Boolean(field), locations, availability: field?.availability};
}
