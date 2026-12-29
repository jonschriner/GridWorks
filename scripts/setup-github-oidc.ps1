# Uses a user-assigned managed identity, so no Entra app registration rights are needed.
# Requires Owner (or Contributor + User Access Administrator) on the resource group.
param(
    [Parameter(Mandatory)]
    [string]$GitHubRepository,

    [Parameter(Mandatory)]
    [string]$ResourceGroup,

    [string]$IdentityName = "id-gridworks-github-deploy",

    [string]$Environment = "azure-gridworks",

    # Overrides the computed subject, e.g. for an older repository still using "repo:owner/name:...".
    [string]$Subject
)

$ErrorActionPreference = "Stop"

function Invoke-Az {
    $output = az @args
    if ($LASTEXITCODE -ne 0) {
        throw "az $($args[0..2] -join ' ') failed."
    }
    $output
}

if ($GitHubRepository -notmatch '^[^/]+/[^/]+$') {
    throw "GitHubRepository must be in owner/repository form."
}

$account = Invoke-Az account show | ConvertFrom-Json

if (-not $Subject) {
    # Repositories created after 2026-07-15 put immutable owner and repository IDs in the subject.
    $repo = Invoke-RestMethod "https://api.github.com/repos/$GitHubRepository"
    $Subject = "repo:$($repo.owner.login)@$($repo.owner.id)/$($repo.name)@$($repo.id):environment:$Environment"
}

$identity = Invoke-Az identity create --resource-group $ResourceGroup --name $IdentityName | ConvertFrom-Json

Invoke-Az identity federated-credential create `
    --resource-group $ResourceGroup `
    --identity-name $IdentityName `
    --name github-gridworks `
    --issuer "https://token.actions.githubusercontent.com" `
    --subject $Subject `
    --audiences "api://AzureADTokenExchange" | Out-Null

$scope = Invoke-Az group show --name $ResourceGroup --query id -o tsv
Invoke-Az role assignment create `
    --assignee-object-id $identity.principalId `
    --assignee-principal-type ServicePrincipal `
    --role Contributor `
    --scope $scope | Out-Null

Write-Host ""
Write-Host "Add these GitHub Environment secrets for '$Environment':"
Write-Host "  AZURE_CLIENT_ID=$($identity.clientId)"
Write-Host "  AZURE_TENANT_ID=$($account.tenantId)"
Write-Host "  AZURE_SUBSCRIPTION_ID=$($account.id)"
Write-Host ""
Write-Host "Add these GitHub Environment variables for '$Environment':"
Write-Host "  AZURE_RESOURCE_GROUP=$ResourceGroup"
Write-Host "  AZURE_WEBAPP_NAME=<the existing web app name>"
Write-Host "  AZURE_ACR_NAME=<the existing ACR name>"
Write-Host ""
Write-Host "Federated subject: $Subject"
Write-Host "In GitHub, restrict the '$Environment' environment's deployment branches to 'main'."
