// GridWorks – Azure infrastructure (single region).
// App Service (Linux, Node 20) runs the API and serves the built SPA; PostgreSQL Flexible Server;
// Storage (blob container for attachments, accessed via managed identity); Key Vault (secrets via
// Key Vault references); Log Analytics + Application Insights.
//
//   az group create -n rg-gridworks-dev -l westus3
//   az deployment group create -g rg-gridworks-dev -f infra/main.bicep -p infra/main.parameters.example.json \
//      -p postgresAdminPassword=<secret> updateRequestSecret=<secret>

targetScope = 'resourceGroup'

@description('Short name used as a prefix for resources (lowercase letters/numbers).')
@minLength(3)
@maxLength(12)
param appName string = 'gridworks'

@allowed(['dev', 'test', 'prod'])
param environmentName string = 'dev'

param location string = resourceGroup().location

@description('App Service plan SKU. B1 for dev, P1v3+ for production.')
param appServiceSku string = 'B1'

@description('Optional container image (e.g. myacr.azurecr.io/gridworks:1.0). Empty = Node 20 runtime with zip deploy.')
param containerImage string = ''

@description('Optional existing Azure Container Registry (same resource group) the web app pulls from with its managed identity.')
param containerRegistryName string = ''

param postgresAdminLogin string = 'gridworksadmin'

@secure()
param postgresAdminPassword string

@description('PostgreSQL compute SKU.')
param postgresSku string = 'Standard_B1ms'

@allowed(['Burstable', 'GeneralPurpose', 'MemoryOptimized'])
param postgresTier string = 'Burstable'

@secure()
@description('HMAC key for update-request links (>= 32 chars).')
param updateRequestSecret string

@description('Comma-separated internal email domains.')
param internalDomains string = 'hdrinc.com'

// Entra ID workforce tenant (HDR staff)
param workforceTenantId string = ''
param workforceApiAudience string = ''
param workforceSpaClientId string = ''
param workforceScopes string = ''

// Entra External ID tenant (outside collaborators)
param externalIssuer string = ''
param externalApiAudience string = ''
param externalSpaClientId string = ''
param externalAuthority string = ''
param externalScopes string = ''

@allowed(['console', 'graph'])
param emailDriver string = 'console'
param graphTenantId string = ''
param graphClientId string = ''
@secure()
param graphClientSecret string = ''
param graphSender string = ''

var suffix = uniqueString(resourceGroup().id, appName, environmentName)
var baseName = '${appName}-${environmentName}'
var webAppName = '${baseName}-${take(suffix, 6)}'
var storageName = toLower('st${take(appName, 10)}${take(suffix, 10)}')
var keyVaultName = 'kv-${take(appName, 8)}-${take(suffix, 10)}'
var postgresName = 'psql-${baseName}-${take(suffix, 6)}'
var databaseName = 'gridworks'
var tags = { app: appName, env: environmentName }

// Built-in role definition ids
var storageBlobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var keyVaultSecretsUser = '4633458b-17de-408a-b874-0445c86b69e6'
var acrPull = '7f951dda-4ed3-4680-a7ca-43fe172d538d'

/* ----------------------------- monitoring ----------------------------- */

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${baseName}-${take(suffix, 6)}'
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${baseName}-${take(suffix, 6)}'
  location: location
  kind: 'web'
  tags: tags
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id
  }
}

/* ------------------------------- storage ------------------------------ */

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_ZRS' }
  tags: tags
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    deleteRetentionPolicy: { enabled: true, days: 14 }
  }
}

resource attachments 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: 'attachments'
  properties: { publicAccess: 'None' }
}

/* ------------------------------ postgres ------------------------------ */

resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: postgresName
  location: location
  tags: tags
  sku: {
    name: postgresSku
    tier: postgresTier
  }
  properties: {
    version: '16'
    administratorLogin: postgresAdminLogin
    administratorLoginPassword: postgresAdminPassword
    storage: { storageSizeGB: 32 }
    backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' }
    highAvailability: { mode: 'Disabled' }
    network: { publicNetworkAccess: 'Enabled' }
  }
}

resource postgresDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: postgres
  name: databaseName
  properties: { charset: 'UTF8', collation: 'en_US.utf8' }
}

// Allows connections from Azure services (App Service outbound IPs). For production prefer
// VNet integration + private access and remove this rule.
resource postgresAllowAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = {
  parent: postgres
  name: 'AllowAzureServices'
  properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' }
}

/* ------------------------------ key vault ----------------------------- */

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: keyVaultName
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    enablePurgeProtection: true
    softDeleteRetentionInDays: 30
  }
}

resource secretDbUrl 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'database-url'
  properties: {
    value: 'postgres://${postgresAdminLogin}:${uriComponent(postgresAdminPassword)}@${postgres.properties.fullyQualifiedDomainName}:5432/${databaseName}'
  }
}

resource secretUpdateRequest 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: 'update-request-secret'
  properties: { value: updateRequestSecret }
}

resource secretGraph 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = if (!empty(graphClientSecret)) {
  parent: vault
  name: 'graph-client-secret'
  properties: { value: graphClientSecret }
}

/* ------------------------------ app service --------------------------- */

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: 'asp-${baseName}-${take(suffix, 6)}'
  location: location
  kind: 'linux'
  tags: tags
  sku: { name: appServiceSku }
  properties: { reserved: true }
}

var baseSettings = [
  { name: 'NODE_ENV', value: 'production' }
  { name: 'PORT', value: '8080' }
  { name: 'WEBSITES_PORT', value: '8080' }
  { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
  { name: 'AUTH_MODE', value: 'oidc' }
  { name: 'INTERNAL_DOMAINS', value: internalDomains }
  { name: 'PUBLIC_BASE_URL', value: 'https://${webAppName}.azurewebsites.net' }
  { name: 'DATABASE_URL', value: '@Microsoft.KeyVault(VaultName=${keyVaultName};SecretName=database-url)' }
  { name: 'DATABASE_SSL', value: 'true' }
  { name: 'SEED_ON_EMPTY', value: environmentName == 'prod' ? 'false' : 'true' }
  { name: 'UPDATE_REQUEST_SECRET', value: '@Microsoft.KeyVault(VaultName=${keyVaultName};SecretName=update-request-secret)' }
  { name: 'STORAGE_DRIVER', value: 'azure' }
  { name: 'AZURE_STORAGE_ACCOUNT_URL', value: storage.properties.primaryEndpoints.blob }
  { name: 'AZURE_STORAGE_CONTAINER', value: attachments.name }
  { name: 'EMAIL_DRIVER', value: emailDriver }
  { name: 'GRAPH_TENANT_ID', value: graphTenantId }
  { name: 'GRAPH_CLIENT_ID', value: graphClientId }
  { name: 'GRAPH_SENDER', value: graphSender }
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
  { name: 'ApplicationInsightsAgent_EXTENSION_VERSION', value: '~3' }
  { name: 'OIDC_WORKFORCE_ISSUER', value: empty(workforceTenantId) ? '' : '${environment().authentication.loginEndpoint}${workforceTenantId}/v2.0' }
  { name: 'OIDC_WORKFORCE_AUDIENCE', value: workforceApiAudience }
  { name: 'OIDC_WORKFORCE_SPA_CLIENT_ID', value: workforceSpaClientId }
  { name: 'OIDC_WORKFORCE_AUTHORITY', value: empty(workforceTenantId) ? '' : '${environment().authentication.loginEndpoint}${workforceTenantId}' }
  { name: 'OIDC_WORKFORCE_SCOPES', value: workforceScopes }
  { name: 'OIDC_EXTERNAL_ISSUER', value: externalIssuer }
  { name: 'OIDC_EXTERNAL_AUDIENCE', value: externalApiAudience }
  { name: 'OIDC_EXTERNAL_SPA_CLIENT_ID', value: externalSpaClientId }
  { name: 'OIDC_EXTERNAL_AUTHORITY', value: externalAuthority }
  { name: 'OIDC_EXTERNAL_SCOPES', value: externalScopes }
]
var graphSecretSetting = empty(graphClientSecret) ? [] : [{ name: 'GRAPH_CLIENT_SECRET', value: '@Microsoft.KeyVault(VaultName=${keyVaultName};SecretName=graph-client-secret)' }]

resource web 'Microsoft.Web/sites@2023-12-01' = {
  name: webAppName
  location: location
  kind: empty(containerImage) ? 'app,linux' : 'app,linux,container'
  tags: tags
  identity: { type: 'SystemAssigned' }
  dependsOn: [secretDbUrl, secretUpdateRequest, postgresDb]
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    keyVaultReferenceIdentity: 'SystemAssigned'
    siteConfig: {
      linuxFxVersion: empty(containerImage) ? 'NODE|20-lts' : 'DOCKER|${containerImage}'
      appCommandLine: empty(containerImage) ? 'node apps/api/dist/server.js' : ''
      alwaysOn: appServiceSku != 'F1'
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
      healthCheckPath: '/api/health'
      acrUseManagedIdentityCreds: !empty(containerRegistryName)
      appSettings: concat(baseSettings, graphSecretSetting)
    }
  }
}

resource webBlobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, web.id, storageBlobDataContributor)
  properties: {
    principalId: web.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributor)
  }
}

resource webVaultRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, web.id, keyVaultSecretsUser)
  properties: {
    principalId: web.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsUser)
  }
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = if (!empty(containerRegistryName)) {
  name: empty(containerRegistryName) ? 'unused' : containerRegistryName
}

resource webAcrRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(containerRegistryName)) {
  scope: registry
  name: guid(resourceGroup().id, containerRegistryName, web.id, acrPull)
  properties: {
    principalId: web.identity.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPull)
  }
}

output webAppName string = web.name
output webAppUrl string = 'https://${web.properties.defaultHostName}'
output postgresHost string = postgres.properties.fullyQualifiedDomainName
output storageAccount string = storage.name
output keyVault string = vault.name
output appInsightsName string = appInsights.name
