param([switch]$DiarizationOnly)
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$modelRoot = Join-Path $repoRoot 'models'
$diarization = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'diarization_model_release.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$diarizationFiles = [ordered]@{}
foreach ($file in $diarization.files.PSObject.Properties) { $diarizationFiles[$file.Name] = $file.Value }

# Use explicit revisions and allowlists. The portable packager copies the contents
# of these folders, so the CI inputs must contain only upstream model files.
$models = @(
    @{
        Repository = 'CohereLabs/cohere-transcribe-2.0-nano'
        Revision = '5c711e69110b7a9759876fe2e1ad4d831ab7bdc8'
        Folder = 'cohere-transcribe-2.0-nano'
        Files = [ordered]@{
            'model.safetensors' = '4b59b6cec716eb988ac7e2e519293d42c5ddd6c615f58914849508f6d2bedc14'
            'config.json' = '257e3681520efc671c34dc065cb04efdb93cb0688ace7654ea2662e5ee506d95'
            'processor_config.json' = 'c6b8badb39b4621af0348edf9c2fca088ff178d8b6e664933c5023ced493b773'
            'generation_config.json' = '66f1c7bee7c16a0ec29b660a9c178693aa3aebc527b5b49491eae5485f947bf4'
            'chat_template.jinja' = '54a355aeca36937a3152140f93316847497717c68bdcbd534ec0db154812746c'
            'tokenizer.json' = 'e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5'
            'tokenizer_config.json' = '9acb489676f6933e83f121cb0974d1f055b283dca5b7bf7c99cc647c7942abc3'
            'special_tokens_map.json' = 'd385b32b139031cd70ae6d5010b6ad47803e4e5e672418a8e2a10353eddb09bf'
            'alignment_tokenizer/tokenizer.json' = 'f8cc0473d6eddf38289a2084c3a12bbf211911ff95819fe5f3ee43c113bb1587'
            'alignment_tokenizer/tokenizer_config.json' = '0c661b8af99274bf302673793b8e85ae90050d330a8be42cf121f61c64c75f68'
        }
    },
    @{
        Repository = 'Systran/faster-whisper-large-v3'
        Revision = 'edaa852ec7e145841d8ffdb056a99866b5f0a478'
        Folder = 'faster-whisper-large-v3'
        Files = [ordered]@{
            'config.json' = 'a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9'
            'model.bin' = '69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1'
            'preprocessor_config.json' = '7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711'
            'tokenizer.json' = '6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca'
            'vocabulary.json' = 'c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1'
        }
    },
    @{
        Repository = $diarization.repository
        Revision = $diarization.revision
        Folder = $diarization.folder
        Files = $diarizationFiles
        Attribution = $diarization.attribution
    }
)
if ($DiarizationOnly) { $models = @($models | Where-Object Folder -eq $diarization.folder) }

if (Test-Path -LiteralPath $modelRoot) {
    throw 'CI model preparation requires an unused repository models path.'
}

foreach ($model in $models) {
    $folder = Join-Path $modelRoot $model.Folder
    $source = "https://huggingface.co/$($model.Repository)"
    foreach ($relativePath in $model.Files.Keys) {
        $destination = Join-Path $folder $relativePath
        $partial = "$destination.partial"
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
        & curl.exe --fail --silent --show-error --location --proto '=https' --proto-redir '=https' `
            --retry 3 --max-time 1200 --output $partial "$source/resolve/$($model.Revision)/$relativePath"
        if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $model.Files[$relativePath]) {
            throw "Model download or SHA-256 check failed: $($model.Repository)/$relativePath"
        }
        Move-Item -LiteralPath $partial -Destination $destination
    }
    if ($model.Attribution) {
        @($model.Attribution, "Source: $source/tree/$($model.Revision)") |
            Set-Content -LiteralPath (Join-Path $folder 'MODEL-SOURCE.txt') -Encoding utf8
    }
    Write-Host "Verified $($model.Repository) at $($model.Revision)"
}
