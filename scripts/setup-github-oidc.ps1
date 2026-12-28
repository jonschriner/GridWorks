param(
    [Parameter(Mandatory)]
    [string]$AppName,

    [Parameter(Mandatory)]
    [string]$GitHubRepository,

    [Parameter(Mandatory)]
    [string]$ResourceGroup,

    [string]$Branch = "main",

    [string]$Environment = "azure-gridworks"
)

$ErrorActionPreference = "Stop"

if ($GitHubRepository -notmatch '^[^/]+/[^/]+$') {
    throw "GitHubRepository must be in owner/repository form."
}

$account = az account show | ConvertFrom-Json
if (-not $account) {
    throw "Run 'az login' first."
}

$application = az ad app create --display-name $AppName | ConvertFrom-Json
az ad sp create --id $application.appId | Out-Null

$credential = @{
    name = "github-$($GitHubRepository.Replace('/', '-'))"
    issuer = "https://token.actions.githubusercontent.com"
    subject = "repo:$GitHubRepository:environment:$Environment"
    description = "GridWorks GitHub Actions deployment"
    audiences = @("api://AzureADTokenExchange")
} | ConvertTo-Json -Compress

$credentialPath = Join-Path $env:TEMP "gridworks-oidc-$PID.json"
try {
    [IO.File]::WriteAllText($credentialPath, $credential)
    az ad app federated-credential create --id $application.appId --parameters "@$credentialPath" | Out-Null
}
finally {
    Remove-Item $credentialPath -ErrorAction SilentlyContinue
}

$subscriptionId = $account.id
$tenantId = $account.tenantId
$scope = az group show --name $ResourceGroup --query id -o tsv
az role assignment create `
    --assignee $application.appId `
    --role Contributor `
    --scope $scope | Out-Null

Write-Host ""
Write-Host "Add these GitHub Environment secrets for '$Environment':"
Write-Host "  AZURE_CLIENT_ID=$($application.appId)"
Write-Host "  AZURE_TENANT_ID=$tenantId"
Write-Host "  AZURE_SUBSCRIPTION_ID=$subscriptionId"
Write-Host ""
Write-Host "Add these GitHub Environment variables for '$Environment':"
Write-Host "  AZURE_RESOURCE_GROUP=$ResourceGroup"
Write-Host "  AZURE_WEBAPP_NAME=<the existing web app name>"
Write-Host "  AZURE_ACR_NAME=<the existing ACR name>"
Write-Host ""
Write-Host "Environment deployments are restricted to:"
Write-Host "  repository: $GitHubRepository"
Write-Host "  branch:     $Branch"
Write-Host "Configure the environment deployment rule in GitHub to protect '$Branch'."
